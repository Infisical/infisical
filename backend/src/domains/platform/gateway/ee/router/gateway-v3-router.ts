import z from "zod";

import { GatewaysV2Schema } from "@app/db/schemas";
import { AuthenticationRefusedError, EntityNotFoundError } from "@app/domains/lib/errors";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType, UserAgentType } from "@app/domains/platform/audit-log/ce/module";
import {
  AuthMethodViewSchema,
  GcpAuthType,
  KubernetesTokenReviewMode,
  ResourceAuthMethodType,
  resourceAuthMethodAuditMetadata,
  ResourceType,
  type TSettableAuthMethod,
  validateAccountIds,
  validateAllowedNames,
  validateAllowedNamespaces,
  validateAllowedProjects,
  validateAllowedServiceAccounts,
  validateAllowedZones,
  validateKubernetesHost,
  validatePrincipalArns
} from "@app/domains/platform/resource-auth/ce/module";
import { ApiDocsTags, GATEWAYS } from "@app/lib/api-docs";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { awsSignedRequestFields } from "@app/lib/credential-checks/aws";
import { logger } from "@app/lib/logger";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { GatewayTransports } from "../../ce/models/gateway-transport";
import { GatewayProbeStatusSchema, GatewayReportedStatusSchema } from "../models/gateway-health";
import { TGatewayV3RouterDeps } from "./types";

const loginRateLimit = { windowMs: 60 * 1000, max: 10 };

const SanitizedGatewayV2Schema = GatewaysV2Schema.pick({
  id: true,
  identityId: true,
  relayId: true,
  name: true,
  createdAt: true,
  updatedAt: true,
  heartbeat: true,
  heartbeatTTL: true,
  directAddress: true,
  directHeartbeat: true
}).extend({
  cliVersion: GatewaysV2Schema.shape.cliVersion.describe(GATEWAYS.RESPONSE.cliVersion),
  cliVersionReportedAt: GatewaysV2Schema.shape.cliVersionReportedAt.describe(GATEWAYS.RESPONSE.cliVersionReportedAt),
  canRevoke: z.boolean()
});

const GatewayWithAuthMethodSchema = SanitizedGatewayV2Schema.extend({
  authMethod: AuthMethodViewSchema
});

const GatewayDetailSchema = GatewayWithAuthMethodSchema.extend({
  reportedStatus: GatewayReportedStatusSchema.nullable().describe(GATEWAYS.RESPONSE.reportedStatus),
  reportedStatusAt: GatewaysV2Schema.shape.reportedStatusAt.describe(GATEWAYS.RESPONSE.reportedStatusAt),
  probeStatus: GatewayProbeStatusSchema.nullable().describe(GATEWAYS.RESPONSE.probeStatus),
  probeStatusAt: GatewaysV2Schema.shape.probeStatusAt.describe(GATEWAYS.RESPONSE.probeStatusAt)
});

const AwsAuthMethodInputSchema = z
  .object({
    method: z.literal(ResourceAuthMethodType.Aws),
    allowedPrincipalArns: validatePrincipalArns.describe(GATEWAYS.AUTH_METHOD.allowedPrincipalArns),
    allowedAccountIds: validateAccountIds
      .refine((val) => val.length <= 2048, "Allowed account IDs must be at most 2048 characters")
      .describe(GATEWAYS.AUTH_METHOD.allowedAccountIds)
  })
  .refine((data) => data.allowedPrincipalArns.trim().length > 0 || data.allowedAccountIds.trim().length > 0, {
    message: "At least one of allowedPrincipalArns or allowedAccountIds must be set",
    path: ["allowedPrincipalArns"]
  });

const GcpAuthMethodInputSchema = z
  .object({
    method: z.literal(ResourceAuthMethodType.Gcp),
    type: z.nativeEnum(GcpAuthType).default(GcpAuthType.Gce).describe(GATEWAYS.AUTH_METHOD.gcpAuthType),
    allowedServiceAccounts: validateAllowedServiceAccounts.describe(GATEWAYS.AUTH_METHOD.allowedServiceAccounts),
    allowedProjects: validateAllowedProjects.describe(GATEWAYS.AUTH_METHOD.allowedProjects),
    allowedZones: validateAllowedZones.describe(GATEWAYS.AUTH_METHOD.allowedZones)
  })
  .refine((data) => data.allowedServiceAccounts.trim().length > 0 || data.allowedProjects.trim().length > 0, {
    message:
      "At least one of allowedServiceAccounts or allowedProjects must be set. A zone on its own restricts nothing, because any GCP customer can create an instance in a given zone.",
    path: ["allowedServiceAccounts"]
  })
  .refine((data) => data.type !== GcpAuthType.Iam || (!data.allowedProjects.trim() && !data.allowedZones.trim()), {
    message:
      "Allowed projects and zones only apply to the Compute Engine token type. Restrict an IAM service account token by service account instead.",
    path: ["allowedProjects"]
  });

const KubernetesAuthMethodInputSchema = z
  .object({
    method: z.literal(ResourceAuthMethodType.Kubernetes),
    kubernetesHost: validateKubernetesHost.optional().describe(GATEWAYS.AUTH_METHOD.kubernetesHost),
    caCertificate: z.string().trim().max(10240).optional().describe(GATEWAYS.AUTH_METHOD.caCertificate),
    tokenReviewerJwt: z.string().trim().max(8192).optional().describe(GATEWAYS.AUTH_METHOD.tokenReviewerJwt),
    tokenReviewMode: z
      .nativeEnum(KubernetesTokenReviewMode)
      .default(KubernetesTokenReviewMode.Api)
      .describe(GATEWAYS.AUTH_METHOD.tokenReviewMode),
    gatewayId: z.string().uuid().nullable().optional().describe(GATEWAYS.AUTH_METHOD.gatewayId),
    gatewayPoolId: z.string().uuid().nullable().optional().describe(GATEWAYS.AUTH_METHOD.gatewayPoolId),
    allowedNamespaces: validateAllowedNamespaces.describe(GATEWAYS.AUTH_METHOD.allowedNamespaces),
    allowedNames: validateAllowedNames.describe(GATEWAYS.AUTH_METHOD.allowedNames),
    allowedAudience: z.string().trim().max(255).default("").describe(GATEWAYS.AUTH_METHOD.allowedAudience),
    verifyTlsCertificate: z.boolean().default(true).describe(GATEWAYS.AUTH_METHOD.verifyTlsCertificate)
  })
  .refine((data) => data.allowedNamespaces.trim().length > 0 || data.allowedNames.trim().length > 0, {
    message: "At least one of allowedNamespaces or allowedNames must be set",
    path: ["allowedNamespaces"]
  })
  .refine((data) => !(data.gatewayId && data.gatewayPoolId), {
    message: "Select either a gateway or a gateway pool to review tokens, not both",
    path: ["gatewayPoolId"]
  })
  .refine((data) => data.tokenReviewMode !== KubernetesTokenReviewMode.Gateway || Boolean(data.gatewayId), {
    message: "Gateway review mode requires a specific gateway to perform the review",
    path: ["gatewayId"]
  })
  // In this mode the selected gateway supplies the TokenReview verdict, so it is the attestor for
  // every login. Pool membership can change afterwards under a different permission, which would
  // let a pool editor add a gateway they control and have it authenticate as this one.
  .refine((data) => data.tokenReviewMode !== KubernetesTokenReviewMode.Gateway || !data.gatewayPoolId, {
    message:
      "A gateway pool cannot perform the review, because its membership can change after this is saved. Select a specific gateway.",
    path: ["gatewayPoolId"]
  })
  // The gateway calls its own API server in gateway review mode, so a host there is not merely
  // unnecessary, it is unused: accepting one lets a host be parked and picked up by a later
  // switch back to API mode.
  .refine((data) => data.tokenReviewMode !== KubernetesTokenReviewMode.Gateway || !data.kubernetesHost, {
    message: "A Kubernetes host does not apply when the gateway performs the review. Remove it.",
    path: ["kubernetesHost"]
  })
  // Only gateway review mode can go without a host, because there the gateway calls its own
  // API server rather than an address we supply.
  .refine((data) => data.tokenReviewMode === KubernetesTokenReviewMode.Gateway || Boolean(data.kubernetesHost), {
    message: "A Kubernetes host is required unless the review mode is Gateway as Reviewer",
    path: ["kubernetesHost"]
  });

const TokenAuthMethodInputSchema = z.object({
  method: z.literal(ResourceAuthMethodType.Token)
});

// Settable methods only: `identity` is read-only and never accepted as input.
const SettableAuthMethodInputSchema = z.union([
  AwsAuthMethodInputSchema,
  GcpAuthMethodInputSchema,
  KubernetesAuthMethodInputSchema,
  TokenAuthMethodInputSchema
]);

type TSettableAuthMethodInput = z.infer<typeof SettableAuthMethodInputSchema>;

// createGateway takes { method, config }; setMethod takes the config flattened onto the method.
const toCreateAuthMethodArg = (input: TSettableAuthMethodInput) => {
  if (input.method === ResourceAuthMethodType.Aws) {
    return {
      method: ResourceAuthMethodType.Aws,
      config: {
        allowedPrincipalArns: input.allowedPrincipalArns,
        allowedAccountIds: input.allowedAccountIds
      }
    } as const;
  }
  if (input.method === ResourceAuthMethodType.Gcp) {
    return {
      method: ResourceAuthMethodType.Gcp,
      config: {
        type: input.type,
        allowedServiceAccounts: input.allowedServiceAccounts,
        allowedProjects: input.allowedProjects,
        allowedZones: input.allowedZones
      }
    } as const;
  }
  if (input.method === ResourceAuthMethodType.Kubernetes) {
    return {
      method: ResourceAuthMethodType.Kubernetes,
      config: {
        kubernetesHost: input.kubernetesHost,
        caCertificate: input.caCertificate,
        tokenReviewerJwt: input.tokenReviewerJwt,
        tokenReviewMode: input.tokenReviewMode,
        gatewayV2Id: input.gatewayId,
        gatewayPoolId: input.gatewayPoolId,
        allowedNamespaces: input.allowedNamespaces,
        allowedNames: input.allowedNames,
        allowedAudience: input.allowedAudience,
        verifyTlsCertificate: input.verifyTlsCertificate
      }
    } as const;
  }
  return { method: ResourceAuthMethodType.Token } as const;
};

const toSetAuthMethodArg = (input: TSettableAuthMethodInput) => {
  if (input.method === ResourceAuthMethodType.Aws) {
    return {
      method: ResourceAuthMethodType.Aws,
      allowedPrincipalArns: input.allowedPrincipalArns,
      allowedAccountIds: input.allowedAccountIds
    } as const;
  }
  if (input.method === ResourceAuthMethodType.Gcp) {
    return {
      method: ResourceAuthMethodType.Gcp,
      type: input.type,
      allowedServiceAccounts: input.allowedServiceAccounts,
      allowedProjects: input.allowedProjects,
      allowedZones: input.allowedZones
    } as const;
  }
  if (input.method === ResourceAuthMethodType.Kubernetes) {
    return {
      method: ResourceAuthMethodType.Kubernetes,
      kubernetesHost: input.kubernetesHost,
      caCertificate: input.caCertificate,
      tokenReviewerJwt: input.tokenReviewerJwt,
      tokenReviewMode: input.tokenReviewMode,
      gatewayV2Id: input.gatewayId,
      gatewayPoolId: input.gatewayPoolId,
      allowedNamespaces: input.allowedNamespaces,
      allowedNames: input.allowedNames,
      allowedAudience: input.allowedAudience,
      verifyTlsCertificate: input.verifyTlsCertificate
    } as const;
  }
  return { method: ResourceAuthMethodType.Token } as const;
};

type TAuditRecordInput = Parameters<TGatewayV3RouterDeps["auditLogRecorderService"]["record"]>[1];

const refusalDetail = (error: unknown) =>
  error instanceof AuthenticationRefusedError ? (error.details as Record<string, unknown> | undefined) : undefined;

export const registerGatewayV3Router = async (
  server: FastifyZodProvider,
  {
    gatewayService,
    gatewayLoginService,
    auditLogRecorderService,
    actorContextService,
    telemetry,
    loginTelemetry
  }: TGatewayV3RouterDeps
) => {
  // Login routes have no request actor, so the audit is recorded on a system context for the gateway's org. Recording
  // never fails the login.
  const recordLoginAudit = async (
    req: { ip: string; headers: { "user-agent"?: string } },
    input: { orgId: string; gatewayId: string; event: TAuditRecordInput["event"]; userAgentType: UserAgentType }
  ) => {
    try {
      const ctx = await actorContextService.system({ orgId: input.orgId });
      await auditLogRecorderService.record(ctx, {
        event: input.event,
        actor: { type: ActorType.GATEWAY, metadata: { gatewayId: input.gatewayId } },
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? "",
        userAgentType: input.userAgentType
      });
    } catch (error) {
      // A failed audit never fails the login.
      logger.error(
        error,
        `gateway login: failed to record audit log [event=${input.event.type}] [gatewayId=${input.gatewayId}]`
      );
    }
  };

  const recordLoginSuccess = (orgId: string, gatewayId: string, method: `${TSettableAuthMethod}`) => {
    loginTelemetry.recordLogin({ resourceType: "gateway", resourceId: gatewayId, orgId, method });
  };

  // Create a gateway. Body requires `authMethod` so create-and-configure happen in one call.
  server.route({
    method: "POST",
    url: "/",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "createGateway",
      tags: [ApiDocsTags.GatewaysV3],
      body: z.object({
        name: slugSchema({ field: "name" }).describe(GATEWAYS.CREATE.name),
        authMethod: SettableAuthMethodInputSchema.describe(GATEWAYS.CREATE.authMethod)
      }),
      response: {
        200: GatewayWithAuthMethodSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const authMethodArg = toCreateAuthMethodArg(req.body.authMethod);

      const {
        gateway,
        authMethod: view,
        canRevoke
      } = await gatewayService.createGateway({
        actor: req.actor,
        name: req.body.name,
        authMethod: authMethodArg
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GATEWAY_CREATE,
          metadata: { gatewayId: gateway.id, name: gateway.name }
        }
      });

      // The allowlist is the authorization, so it belongs in the log at creation, not only on edit.
      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.RESOURCE_AUTH_METHOD_CREATE,
          metadata: resourceAuthMethodAuditMetadata({
            resourceType: "gateway",
            resourceId: gateway.id,
            resourceName: gateway.name,
            view
          })
        }
      });

      return { ...gateway, canRevoke, authMethod: view };
    }
  });

  server.route({
    method: "GET",
    url: "/:gatewayId",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getGateway",
      tags: [ApiDocsTags.GatewaysV3],
      params: z.object({ gatewayId: z.string().trim().uuid() }),
      response: { 200: GatewayDetailSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      return gatewayService.getGatewayById({ actor: req.actor, gatewayId: req.params.gatewayId });
    }
  });

  server.route({
    method: "PATCH",
    url: "/:gatewayId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "updateGateway",
      tags: [ApiDocsTags.GatewaysV3],
      params: z.object({ gatewayId: z.string().trim().uuid() }),
      body: z.object({
        name: slugSchema({ field: "name" }).optional().describe(GATEWAYS.UPDATE.name),
        authMethod: SettableAuthMethodInputSchema.optional().describe(GATEWAYS.UPDATE.authMethod)
      }),
      response: { 200: GatewayWithAuthMethodSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const resource = { type: ResourceType.Gateway, id: req.params.gatewayId } as const;

      // Before the auth method is touched, so the usual rejection leaves nothing applied.
      if (req.body.name) {
        await gatewayService.assertGatewayNameAvailable({
          actor: req.actor,
          gatewayId: req.params.gatewayId,
          name: req.body.name
        });
      }

      // Auth first: it is the half that fails, so a rejection cannot leave behind a rename.
      if (req.body.authMethod) {
        const result = await gatewayLoginService.setAuthMethod({
          resource,
          authMethod: toSetAuthMethodArg(req.body.authMethod),
          actor: req.actor
        });

        // Before the rename, so a failed rename cannot lose the record.
        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.RESOURCE_AUTH_METHOD_UPDATE,
            metadata: resourceAuthMethodAuditMetadata({
              resourceType: "gateway",
              resourceId: req.params.gatewayId,
              resourceName: result.resourceName,
              view: result.authMethod
            })
          }
        });

        telemetry.record(req, {
          event: PostHogEventTypes.ResourceAuthMethodUpdated,
          organizationId: req.actor.orgId,
          properties: {
            resourceType: "gateway",
            resourceId: req.params.gatewayId,
            orgId: req.actor.orgId,
            method: result.authMethod.method as TSettableAuthMethod
          }
        });
      }

      // Held onto for the response: it comes from the primary, and a lagging replica read
      // would hand back the old name.
      let renamed;
      if (req.body.name) {
        const result = await gatewayService.renameGateway({
          actor: req.actor,
          gatewayId: req.params.gatewayId,
          name: req.body.name
        });
        renamed = result.gateway;
        if (!renamed) throw new EntityNotFoundError({ message: `Gateway ${req.params.gatewayId} not found` });

        if (result.previousName !== renamed.name) {
          await auditLogRecorderService.record(req.actor, {
            event: {
              type: EventType.GATEWAY_UPDATE,
              metadata: { gatewayId: renamed.id, name: renamed.name, previousName: result.previousName }
            }
          });
        }
      }

      const detail = await gatewayService.getGatewayById({ actor: req.actor, gatewayId: req.params.gatewayId });
      return { ...detail, ...renamed, canRevoke: detail.canRevoke, authMethod: detail.authMethod };
    }
  });

  server.route({
    method: "POST",
    url: "/:gatewayId/token-auth/generate-enrollment-token",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "mintGatewayEnrollmentToken",
      tags: [ApiDocsTags.GatewaysV3],
      params: z.object({ gatewayId: z.string().trim().uuid() }),
      response: {
        200: z.object({
          token: z.string(),
          expiresAt: z.date()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const result = await gatewayLoginService.mintEnrollmentToken({
        resource: { type: ResourceType.Gateway, id: req.params.gatewayId },
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GATEWAY_ENROLLMENT_TOKEN_CREATE,
          metadata: { tokenId: result.id, name: result.resourceName }
        }
      });

      return { token: result.token, expiresAt: result.expiresAt };
    }
  });

  server.route({
    method: "POST",
    url: "/:gatewayId/revoke",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "revokeGatewayAccess",
      tags: [ApiDocsTags.GatewaysV3],
      params: z.object({ gatewayId: z.string().trim().uuid() }),
      response: {
        200: z.object({
          method: z.enum(["aws", "gcp", "kubernetes", "token"])
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const result = await gatewayLoginService.revokeAccess({
        resource: { type: ResourceType.Gateway, id: req.params.gatewayId },
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.RESOURCE_AUTH_METHOD_REVOKE,
          metadata: {
            resourceType: "gateway",
            resourceId: req.params.gatewayId,
            method: result.method,
            resourceName: result.resourceName
          }
        }
      });

      return { method: result.method };
    }
  });

  server.route({
    method: "POST",
    url: "/login",
    config: { rateLimit: loginRateLimit },
    schema: {
      operationId: "loginGateway",
      tags: [ApiDocsTags.GatewaysV3],
      description: "Gateway login. Body discriminates on `method` for AWS, GCP, Kubernetes, or token authentication.",
      body: z.discriminatedUnion("method", [
        z.object({
          method: z.literal(ResourceAuthMethodType.Aws),
          gatewayId: z.string().trim().uuid().describe(GATEWAYS.LOGIN.gatewayId),
          iamHttpRequestMethod: awsSignedRequestFields.iamHttpRequestMethod.describe(
            GATEWAYS.LOGIN.iamHttpRequestMethod
          ),
          iamRequestBody: awsSignedRequestFields.iamRequestBody.describe(GATEWAYS.LOGIN.iamRequestBody),
          iamRequestHeaders: awsSignedRequestFields.iamRequestHeaders.describe(GATEWAYS.LOGIN.iamRequestHeaders)
        }),
        z.object({
          method: z.literal(ResourceAuthMethodType.Gcp),
          gatewayId: z.string().trim().uuid().describe(GATEWAYS.LOGIN.gatewayId),
          jwt: z.string().trim().min(1).max(8192).describe(GATEWAYS.LOGIN.gcpJwt)
        }),
        z.object({
          method: z.literal(ResourceAuthMethodType.Kubernetes),
          gatewayId: z.string().trim().uuid().describe(GATEWAYS.LOGIN.gatewayId),
          jwt: z.string().trim().min(1).max(8192).describe(GATEWAYS.LOGIN.jwt)
        }),
        z.object({
          method: z.literal(ResourceAuthMethodType.Token),
          token: z.string().min(1).describe(GATEWAYS.LOGIN.token)
        })
      ]),
      response: {
        200: z.object({
          accessToken: z.string(),
          gatewayId: z.string(),
          tokenType: z.literal("Bearer")
        })
      }
    },
    handler: async (req) => {
      if (req.body.method === ResourceAuthMethodType.Aws) {
        try {
          const result = await gatewayLoginService.loginWithAws({
            resource: { type: ResourceType.Gateway, id: req.body.gatewayId },
            iamHttpRequestMethod: req.body.iamHttpRequestMethod,
            iamRequestBody: req.body.iamRequestBody,
            iamRequestHeaders: req.body.iamRequestHeaders
          });

          await recordLoginAudit(req, {
            orgId: result.orgId,
            gatewayId: result.resourceId,
            userAgentType: UserAgentType.OTHER,
            event: {
              type: EventType.RESOURCE_AUTH_METHOD_LOGIN,
              metadata: {
                resourceType: "gateway",
                resourceId: result.resourceId,
                resourceName: result.resourceName,
                method: "aws",
                methodConfigId: result.configId,
                principalArn: result.principalArn,
                accountId: result.accountId
              }
            }
          });

          recordLoginSuccess(result.orgId, result.resourceId, "aws");

          return {
            accessToken: result.accessToken,
            gatewayId: result.resourceId,
            tokenType: "Bearer" as const
          };
        } catch (error) {
          const detail = refusalDetail(error);
          if (error instanceof AuthenticationRefusedError && detail?.resourceId) {
            await recordLoginAudit(req, {
              orgId: detail.orgId as string,
              gatewayId: detail.resourceId as string,
              userAgentType: UserAgentType.OTHER,
              event: {
                type: EventType.RESOURCE_AUTH_METHOD_LOGIN_FAILED,
                metadata: {
                  resourceType: "gateway",
                  resourceId: detail.resourceId as string,
                  resourceName: detail.resourceName as string | undefined,
                  method: "aws",
                  reasonCode: detail.reasonCode as string,
                  message: error.message,
                  principalArn: detail.principalArn as string | undefined,
                  accountId: detail.accountId as string | undefined
                }
              }
            });
          }
          throw error;
        }
      }

      if (req.body.method === ResourceAuthMethodType.Gcp) {
        try {
          const result = await gatewayLoginService.loginWithGcp({
            resource: { type: ResourceType.Gateway, id: req.body.gatewayId },
            jwt: req.body.jwt
          });

          await recordLoginAudit(req, {
            orgId: result.orgId,
            gatewayId: result.resourceId,
            userAgentType: UserAgentType.OTHER,
            event: {
              type: EventType.RESOURCE_AUTH_METHOD_LOGIN,
              metadata: {
                resourceType: "gateway",
                resourceId: result.resourceId,
                resourceName: result.resourceName,
                method: ResourceAuthMethodType.Gcp,
                methodConfigId: result.configId,
                gcpServiceAccountEmail: result.serviceAccountEmail,
                gcpProjectId: result.projectId,
                gcpZone: result.zone
              }
            }
          });

          recordLoginSuccess(result.orgId, result.resourceId, ResourceAuthMethodType.Gcp);

          return {
            accessToken: result.accessToken,
            gatewayId: result.resourceId,
            tokenType: "Bearer" as const
          };
        } catch (error) {
          const detail = refusalDetail(error);
          if (error instanceof AuthenticationRefusedError && detail?.resourceId) {
            await recordLoginAudit(req, {
              orgId: detail.orgId as string,
              gatewayId: detail.resourceId as string,
              userAgentType: UserAgentType.OTHER,
              event: {
                type: EventType.RESOURCE_AUTH_METHOD_LOGIN_FAILED,
                metadata: {
                  resourceType: "gateway",
                  resourceId: detail.resourceId as string,
                  resourceName: detail.resourceName as string | undefined,
                  method: ResourceAuthMethodType.Gcp,
                  reasonCode: detail.reasonCode as string,
                  message: error.message,
                  gcpServiceAccountEmail: detail.serviceAccountEmail as string | undefined,
                  gcpProjectId: detail.projectId as string | undefined,
                  gcpZone: detail.zone as string | undefined
                }
              }
            });
          }
          throw error;
        }
      }

      if (req.body.method === ResourceAuthMethodType.Kubernetes) {
        try {
          const result = await gatewayLoginService.loginWithKubernetes({
            resource: { type: ResourceType.Gateway, id: req.body.gatewayId },
            jwt: req.body.jwt
          });

          await recordLoginAudit(req, {
            orgId: result.orgId,
            gatewayId: result.resourceId,
            userAgentType: UserAgentType.OTHER,
            event: {
              type: EventType.RESOURCE_AUTH_METHOD_LOGIN,
              metadata: {
                resourceType: "gateway",
                resourceId: result.resourceId,
                resourceName: result.resourceName,
                method: ResourceAuthMethodType.Kubernetes,
                methodConfigId: result.configId,
                kubernetesNamespace: result.namespace,
                kubernetesServiceAccountName: result.serviceAccountName
              }
            }
          });

          recordLoginSuccess(result.orgId, result.resourceId, ResourceAuthMethodType.Kubernetes);

          return {
            accessToken: result.accessToken,
            gatewayId: result.resourceId,
            tokenType: "Bearer" as const
          };
        } catch (error) {
          const detail = refusalDetail(error);
          if (error instanceof AuthenticationRefusedError && detail?.resourceId) {
            await recordLoginAudit(req, {
              orgId: detail.orgId as string,
              gatewayId: detail.resourceId as string,
              userAgentType: UserAgentType.OTHER,
              event: {
                type: EventType.RESOURCE_AUTH_METHOD_LOGIN_FAILED,
                metadata: {
                  resourceType: "gateway",
                  resourceId: detail.resourceId as string,
                  resourceName: detail.resourceName as string | undefined,
                  method: ResourceAuthMethodType.Kubernetes,
                  reasonCode: detail.reasonCode as string,
                  message: error.message,
                  kubernetesNamespace: detail.namespace as string | undefined,
                  kubernetesServiceAccountName: detail.serviceAccountName as string | undefined
                }
              }
            });
          }
          throw error;
        }
      }

      const result = await gatewayLoginService.loginWithToken({
        token: req.body.token,
        expectedResourceType: ResourceType.Gateway
      });

      await recordLoginAudit(req, {
        orgId: result.orgId,
        gatewayId: result.resourceId,
        userAgentType: UserAgentType.CLI,
        event: {
          type: EventType.RESOURCE_AUTH_METHOD_LOGIN,
          metadata: {
            resourceType: "gateway",
            resourceId: result.resourceId,
            resourceName: result.resourceName,
            method: "token",
            methodConfigId: result.resourceId,
            enrollmentTokenId: result.enrollmentTokenId
          }
        }
      });

      recordLoginSuccess(result.orgId, result.resourceId, "token");

      return {
        accessToken: result.accessToken,
        gatewayId: result.resourceId,
        tokenType: "Bearer" as const
      };
    }
  });

  // Kept for deployed gateway CLIs that hardcode this URL. New CLIs hit POST /v3/gateways/login.
  server.route({
    method: "POST",
    url: "/token-auth/enroll",
    config: { rateLimit: loginRateLimit },
    schema: {
      operationId: "enrollGatewayWithToken",
      deprecated: true,
      description: 'Deprecated. Use POST /v3/gateways/login with body { method: "token", token } instead.',
      body: z.object({ token: z.string().min(1) }),
      response: {
        200: z.object({ accessToken: z.string(), gatewayId: z.string() })
      }
    },
    handler: async (req) => {
      const result = await gatewayLoginService.loginWithToken({
        token: req.body.token,
        expectedResourceType: ResourceType.Gateway
      });

      await recordLoginAudit(req, {
        orgId: result.orgId,
        gatewayId: result.resourceId,
        userAgentType: UserAgentType.CLI,
        event: {
          type: EventType.RESOURCE_AUTH_METHOD_LOGIN,
          metadata: {
            resourceType: "gateway",
            resourceId: result.resourceId,
            resourceName: result.resourceName,
            method: "token",
            methodConfigId: result.resourceId,
            enrollmentTokenId: result.enrollmentTokenId
          }
        }
      });

      return { accessToken: result.accessToken, gatewayId: result.resourceId };
    }
  });

  server.route({
    method: "POST",
    url: "/connect",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "connectGateway",
      body: z.object({
        relayName: z.string().trim().min(1).max(32).optional(),
        directAddress: z.string().trim().min(3).max(255).optional()
      }),
      response: {
        200: z.object({
          gatewayId: z.string(),
          directAddress: z.string().optional(),
          relayHost: z.string().optional(),
          pki: z.object({
            serverCertificate: z.string(),
            serverPrivateKey: z.string(),
            clientCertificateChain: z.string()
          }),
          ssh: z
            .object({
              clientCertificate: z.string(),
              clientPrivateKey: z.string(),
              serverCAPublicKey: z.string()
            })
            .optional()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.GATEWAY_ACCESS_TOKEN]),
    handler: async (req) => {
      const connected = await gatewayService.connectGateway({
        orgId: req.actor.orgId,
        actorId: req.actor.id,
        actorType: req.actor.type,
        relayName: req.body.relayName,
        directAddress: req.body.directAddress,
        tokenVersion: req.auth.authMode === AuthMode.GATEWAY_ACCESS_TOKEN ? req.auth.token.tokenVersion : undefined,
        userAgent: req.headers["user-agent"]
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GATEWAY_CONNECT,
          metadata: {
            gatewayId: connected.gatewayId,
            name: connected.gatewayName,
            transports: GatewayTransports.listOffered(connected),
            directAddress: connected.directAddress,
            relayName: req.body.relayName
          }
        }
      });

      return connected;
    }
  });
};
