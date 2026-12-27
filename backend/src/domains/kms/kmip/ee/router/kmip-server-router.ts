import { z } from "zod";

import { KmipServersSchema } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { EventType, UserAgentType } from "@app/domains/platform/audit-log-core/ce/module";
import {
  AuthMethodViewSchema,
  resourceAuthMethodAuditMetadata,
  ResourceAuthMethodType,
  validateAccountIds,
  validatePrincipalArns
} from "@app/domains/platform/resource-auth/ce/module";
import { ApiDocsTags } from "@app/lib/api-docs";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { awsSignedRequestFields } from "@app/lib/credential-checks/aws";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipServerCertificateTtl } from "../models/kmip-server-certificate-ttl";
import { TKmipServerCredentials } from "../services/kmip-servers/service";
import { kmipCertificateTtlField, kmipKeyAlgorithmField, kmipServerHostnamesOrIpsField } from "./schemas";
import { TKmipServerRegistrationRouterDeps, TKmipServerRouterDeps } from "./types";

const loginRateLimit = { windowMs: 60 * 1000, max: 10 };

const SanitizedKmipServerSchema = KmipServersSchema.pick({
  id: true,
  name: true,
  hostnamesOrIps: true,
  ttl: true,
  keyAlgorithm: true,
  createdAt: true,
  updatedAt: true
}).extend({
  canRevoke: z.boolean()
});

const KmipServerWithAuthMethodSchema = SanitizedKmipServerSchema.extend({
  authMethod: AuthMethodViewSchema
});

const KmipServerCredentialsSchema = z.object({
  clientCertificateChain: z.string(),
  certificateChain: z.string(),
  certificate: z.string(),
  privateKey: z.string()
});

const AwsAuthMethodInputSchema = z.object({
  method: z.literal(ResourceAuthMethodType.Aws),
  allowedPrincipalArns: validatePrincipalArns,
  allowedAccountIds: validateAccountIds.refine(
    (val) => val.length <= 2048,
    "Allowed account IDs must be at most 2048 characters"
  )
});

const TokenAuthMethodInputSchema = z.object({
  method: z.literal(ResourceAuthMethodType.Token)
});

// Discriminated on `method` so a bad ARN or account ID surfaces its own field error and path rather than a generic
// union error. A discriminated union's options must be plain objects, so the check across fields runs on the union.
const SettableAuthMethodInputSchema = z
  .discriminatedUnion("method", [AwsAuthMethodInputSchema, TokenAuthMethodInputSchema])
  .superRefine((data, ctx) => {
    if (
      data.method === ResourceAuthMethodType.Aws &&
      data.allowedPrincipalArns.trim().length === 0 &&
      data.allowedAccountIds.trim().length === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["allowedPrincipalArns"],
        message: "At least one of allowedPrincipalArns or allowedAccountIds must be set"
      });
    }
  });

type TSettableAuthMethodInput = z.infer<typeof SettableAuthMethodInputSchema>;

// createKmipServer takes { method, config }; setAuthMethod takes the config flattened onto the method.
const toCreateAuthMethodArg = (input: TSettableAuthMethodInput) => {
  if (input.method === ResourceAuthMethodType.Token) return { method: input.method } as const;
  const { method, ...config } = input;
  return { method, config } as const;
};

const certificateAuditMetadata = ({
  serverCertificateSerialNumber,
  hostnamesOrIps,
  commonName,
  keyAlgorithm,
  ttl
}: TKmipServerCredentials) => ({ serverCertificateSerialNumber, hostnamesOrIps, commonName, keyAlgorithm, ttl });

type TAuditRecordInput = Parameters<TKmipServerRouterDeps["auditLogRecorderService"]["record"]>[1];

const refusalDetail = (error: unknown) =>
  error instanceof AuthenticationRefusedError ? (error.details as Record<string, unknown> | undefined) : undefined;

export const registerKmipServerRouter = async (
  server: FastifyZodProvider,
  { kmipServerService, kmipServerLoginService, auditLogRecorderService, actorContextService }: TKmipServerRouterDeps
) => {
  const recordLoginAudit = async (
    req: { ip: string; headers: { "user-agent"?: string } },
    input: { orgId: string; kmipServerId: string; event: TAuditRecordInput["event"]; userAgentType: UserAgentType }
  ) => {
    try {
      const ctx = await actorContextService.system({ orgId: input.orgId });
      await auditLogRecorderService.record(ctx, {
        event: input.event,
        actor: { type: ActorType.KMIP_SERVER, metadata: { kmipServerId: input.kmipServerId } },
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? "",
        userAgentType: input.userAgentType
      });
    } catch (error) {
      // A failed audit never fails the login.
      logger.error(
        error,
        `kmip server login: failed to record audit log [event=${input.event.type}] [kmipServerId=${input.kmipServerId}]`
      );
    }
  };

  server.route({
    method: "POST",
    url: "/",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "createKmipServer",
      tags: [ApiDocsTags.KmipServers],
      description: "Create a new KMIP server with an initial auth method.",
      body: z.object({
        name: slugSchema({ min: 1, max: 32, field: "name" }),
        hostnamesOrIps: kmipServerHostnamesOrIpsField,
        ttl: kmipCertificateTtlField.optional().default(KmipServerCertificateTtl.DEFAULT),
        keyAlgorithm: kmipKeyAlgorithmField.optional().default(CertKeyAlgorithm.RSA_2048),
        authMethod: SettableAuthMethodInputSchema
      }),
      response: {
        200: KmipServerWithAuthMethodSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { kmipServer, authMethod } = await kmipServerService.createKmipServer({
        actor: req.actor,
        name: req.body.name,
        hostnamesOrIps: req.body.hostnamesOrIps,
        ttl: req.body.ttl,
        keyAlgorithm: req.body.keyAlgorithm,
        authMethod: toCreateAuthMethodArg(req.body.authMethod)
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.KMIP_SERVER_CREATE,
          metadata: { kmipServerId: kmipServer.id, name: kmipServer.name }
        }
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.RESOURCE_AUTH_METHOD_CREATE,
          metadata: resourceAuthMethodAuditMetadata({
            resourceType: "kmip",
            resourceId: kmipServer.id,
            resourceName: kmipServer.name,
            view: authMethod
          })
        }
      });

      const canRevoke = await kmipServerLoginService.canRevoke(kmipServer);
      return { ...kmipServer, canRevoke, authMethod };
    }
  });

  server.route({
    method: "GET",
    url: "/:kmipServerId",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getKmipServer",
      tags: [ApiDocsTags.KmipServers],
      params: z.object({ kmipServerId: z.string().uuid() }),
      response: {
        200: KmipServerWithAuthMethodSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { kmipServer, authMethod } = await kmipServerService.getKmipServer({
        actor: req.actor,
        kmipServerId: req.params.kmipServerId
      });
      const canRevoke = await kmipServerLoginService.canRevoke(kmipServer);
      return { ...kmipServer, canRevoke, authMethod };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "listKmipServers",
      tags: [ApiDocsTags.KmipServers],
      response: {
        200: z.array(SanitizedKmipServerSchema.omit({ canRevoke: true }))
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => kmipServerService.listKmipServers({ actor: req.actor })
  });

  server.route({
    method: "PATCH",
    url: "/:kmipServerId",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "updateKmipServer",
      tags: [ApiDocsTags.KmipServers],
      params: z.object({ kmipServerId: z.string().uuid() }),
      body: z.object({
        hostnamesOrIps: kmipServerHostnamesOrIpsField.optional(),
        ttl: kmipCertificateTtlField
          .nullable()
          .optional()
          .describe("Validity period of the server certificate. Pass null to clear a custom TTL and use the default."),
        keyAlgorithm: kmipKeyAlgorithmField.optional(),
        authMethod: SettableAuthMethodInputSchema.optional()
      }),
      response: {
        200: KmipServerWithAuthMethodSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { kmipServerId } = req.params;
      const { hostnamesOrIps, ttl, keyAlgorithm, authMethod: authMethodInput } = req.body;
      const hasFieldUpdate = hostnamesOrIps !== undefined || ttl !== undefined || keyAlgorithm !== undefined;

      const updated = hasFieldUpdate
        ? await kmipServerService.updateKmipServer({
            actor: req.actor,
            kmipServerId,
            hostnamesOrIps,
            ttl,
            keyAlgorithm
          })
        : null;

      // Before the auth method is touched, so a refused change there can't lose the record of this one.
      if (updated) {
        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.KMIP_SERVER_UPDATE,
            metadata: { kmipServerId, name: updated.name }
          }
        });
      }

      const current = authMethodInput
        ? await kmipServerLoginService.setAuthMethod({ actor: req.actor, kmipServerId, authMethod: authMethodInput })
        : await kmipServerService.getKmipServer({ actor: req.actor, kmipServerId });

      if (authMethodInput) {
        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.RESOURCE_AUTH_METHOD_UPDATE,
            metadata: resourceAuthMethodAuditMetadata({
              resourceType: "kmip",
              resourceId: kmipServerId,
              resourceName: current.kmipServer.name,
              view: current.authMethod
            })
          }
        });
      }

      // The updated row comes from the primary, while a lagging replica could still hold the old fields.
      const kmipServer = updated ?? current.kmipServer;
      const canRevoke = await kmipServerLoginService.canRevoke(kmipServer);
      return { ...kmipServer, canRevoke, authMethod: current.authMethod };
    }
  });

  server.route({
    method: "POST",
    url: "/:kmipServerId/token-auth/generate-enrollment-token",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "generateKmipServerEnrollmentToken",
      tags: [ApiDocsTags.KmipServers],
      params: z.object({ kmipServerId: z.string().uuid() }),
      response: {
        200: z.object({ token: z.string(), expiresAt: z.date() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const result = await kmipServerLoginService.mintEnrollmentToken({
        actor: req.actor,
        kmipServerId: req.params.kmipServerId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.KMIP_SERVER_ENROLLMENT_TOKEN_CREATE,
          metadata: { tokenId: result.id, name: result.kmipServerName }
        }
      });

      return { token: result.token, expiresAt: result.expiresAt };
    }
  });

  server.route({
    method: "POST",
    url: "/:kmipServerId/revoke",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "revokeKmipServerAccess",
      tags: [ApiDocsTags.KmipServers],
      params: z.object({ kmipServerId: z.string().uuid() }),
      response: {
        200: z.object({ method: z.string() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const result = await kmipServerLoginService.revokeAccess({
        actor: req.actor,
        kmipServerId: req.params.kmipServerId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.RESOURCE_AUTH_METHOD_REVOKE,
          metadata: {
            resourceType: "kmip",
            resourceId: req.params.kmipServerId,
            method: result.method,
            resourceName: result.kmipServerName
          }
        }
      });

      return { method: result.method };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:kmipServerId",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "deleteKmipServer",
      tags: [ApiDocsTags.KmipServers],
      params: z.object({ kmipServerId: z.string().uuid() }),
      response: {
        200: SanitizedKmipServerSchema.omit({ canRevoke: true })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const kmipServer = await kmipServerService.deleteKmipServer({
        actor: req.actor,
        kmipServerId: req.params.kmipServerId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.KMIP_SERVER_DELETE,
          metadata: { kmipServerId: kmipServer.id, name: kmipServer.name }
        }
      });

      return kmipServer;
    }
  });

  server.route({
    method: "POST",
    url: "/login",
    config: { rateLimit: loginRateLimit },
    schema: {
      operationId: "loginKmipServer",
      tags: [ApiDocsTags.KmipServers],
      body: z.discriminatedUnion("method", [
        z.object({
          method: z.literal(ResourceAuthMethodType.Aws),
          kmipServerId: z.string().uuid(),
          ...awsSignedRequestFields
        }),
        z.object({
          method: z.literal(ResourceAuthMethodType.Token),
          token: z.string().min(1)
        })
      ]),
      response: {
        200: z.object({
          accessToken: z.string(),
          kmipServerId: z.string(),
          tokenType: z.literal("Bearer")
        })
      }
    },
    handler: async (req) => {
      if (req.body.method === ResourceAuthMethodType.Aws) {
        try {
          const result = await kmipServerLoginService.loginWithAws({
            kmipServerId: req.body.kmipServerId,
            iamHttpRequestMethod: req.body.iamHttpRequestMethod,
            iamRequestBody: req.body.iamRequestBody,
            iamRequestHeaders: req.body.iamRequestHeaders
          });

          await recordLoginAudit(req, {
            orgId: result.orgId,
            kmipServerId: result.kmipServerId,
            userAgentType: UserAgentType.OTHER,
            event: {
              type: EventType.RESOURCE_AUTH_METHOD_LOGIN,
              metadata: {
                resourceType: "kmip",
                resourceId: result.kmipServerId,
                resourceName: result.kmipServerName,
                method: "aws",
                methodConfigId: result.configId,
                principalArn: result.principalArn,
                accountId: result.accountId
              }
            }
          });

          return {
            accessToken: result.accessToken,
            kmipServerId: result.kmipServerId,
            tokenType: "Bearer" as const
          };
        } catch (error) {
          const detail = refusalDetail(error);
          if (error instanceof AuthenticationRefusedError && detail?.resourceId) {
            await recordLoginAudit(req, {
              orgId: detail.orgId as string,
              kmipServerId: detail.resourceId as string,
              userAgentType: UserAgentType.OTHER,
              event: {
                type: EventType.RESOURCE_AUTH_METHOD_LOGIN_FAILED,
                metadata: {
                  resourceType: "kmip",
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

      const result = await kmipServerLoginService.loginWithToken({ token: req.body.token });

      await recordLoginAudit(req, {
        orgId: result.orgId,
        kmipServerId: result.kmipServerId,
        userAgentType: UserAgentType.CLI,
        event: {
          type: EventType.RESOURCE_AUTH_METHOD_LOGIN,
          metadata: {
            resourceType: "kmip",
            resourceId: result.kmipServerId,
            resourceName: result.kmipServerName,
            method: "token",
            methodConfigId: result.kmipServerId,
            enrollmentTokenId: result.enrollmentTokenId
          }
        }
      });

      return {
        accessToken: result.accessToken,
        kmipServerId: result.kmipServerId,
        tokenType: "Bearer" as const
      };
    }
  });

  server.route({
    method: "POST",
    url: "/connect",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "connectKmipServer",
      response: {
        200: KmipServerCredentialsSchema
      }
    },
    onRequest: verifyAuth([AuthMode.KMIP_SERVER_ACCESS_TOKEN]),
    handler: async (req) => {
      const credentials = await kmipServerService.connectKmipServer({ actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.KMIP_SERVER_CONNECT, metadata: certificateAuditMetadata(credentials) }
      });

      return credentials;
    }
  });
};

// Mounted on its own because its path sits beside /servers, not under it. Only for KMIP servers deployed with a machine
// identity; enrolled ones call /servers/connect.
export const registerKmipServerRegistrationRouter = async (
  server: FastifyZodProvider,
  { kmipServerService, auditLogRecorderService }: TKmipServerRegistrationRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/server-registration",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "registerKmipServer",
      body: z.object({
        hostnamesOrIps: kmipServerHostnamesOrIpsField,
        commonName: z.string().trim().min(1).optional(),
        keyAlgorithm: kmipKeyAlgorithmField.optional().default(CertKeyAlgorithm.RSA_2048),
        ttl: z.string().refine((val) => ms(val) > 0, "TTL must be a positive number")
      }),
      response: {
        200: KmipServerCredentialsSchema
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const credentials = await kmipServerService.registerKmipServer({ actor: req.actor, ...req.body });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.REGISTER_KMIP_SERVER, metadata: certificateAuditMetadata(credentials) }
      });

      return credentials;
    }
  });
};
