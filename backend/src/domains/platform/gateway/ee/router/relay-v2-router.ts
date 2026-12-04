import z from "zod";

import { RelaysSchema } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import {
  AuthMethodViewSchema,
  resourceAuthMethodAuditMetadata,
  ResourceAuthMethodType,
  ResourceType,
  validateAccountIds,
  validatePrincipalArns
} from "@app/domains/platform/resource-auth/ce/module";
import { EventType, UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TRelayV2RouterDeps } from "./types";

const relayRef = (id: string) => ({ type: ResourceType.Relay as const, id });

const loginRateLimit = { windowMs: 60 * 1000, max: 10 };

const SanitizedRelaySchema = RelaysSchema.pick({
  id: true,
  identityId: true,
  name: true,
  host: true,
  createdAt: true,
  updatedAt: true,
  heartbeat: true
}).extend({
  canRevoke: z.boolean()
});

const RelayWithAuthMethodSchema = SanitizedRelaySchema.extend({
  authMethod: AuthMethodViewSchema
});

const AwsAuthMethodInputSchema = z
  .object({
    method: z.literal(ResourceAuthMethodType.Aws),
    allowedPrincipalArns: validatePrincipalArns,
    allowedAccountIds: validateAccountIds.refine(
      (val) => val.length <= 2048,
      "Allowed account IDs must be at most 2048 characters"
    )
  })
  .refine((data) => data.allowedPrincipalArns.trim().length > 0 || data.allowedAccountIds.trim().length > 0, {
    message: "At least one of allowedPrincipalArns or allowedAccountIds must be set",
    path: ["allowedPrincipalArns"]
  });

const TokenAuthMethodInputSchema = z.object({
  method: z.literal(ResourceAuthMethodType.Token)
});

const SettableAuthMethodInputSchema = z.union([AwsAuthMethodInputSchema, TokenAuthMethodInputSchema]);

export const registerRelayV2Router = async (
  server: FastifyZodProvider,
  { relayService, gatewayLoginService, auditLogRecorderService, actorContextService }: TRelayV2RouterDeps
) => {
  const recordLoginAudit = async (
    orgId: string,
    relayId: string,
    req: { ip: string; headers: { "user-agent"?: string } },
    input: Parameters<typeof auditLogRecorderService.record>[1]["event"],
    userAgentType: UserAgentType
  ) => {
    try {
      const ctx = await actorContextService.system({ orgId });
      await auditLogRecorderService.record(ctx, {
        event: input,
        actor: { type: ActorType.RELAY, metadata: { relayId } },
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? "",
        userAgentType
      });
    } catch (error) {
      // A failed audit never fails the login.
      logger.error(error, `relay login: failed to record audit log [event=${input.type}] [relayId=${relayId}]`);
    }
  };

  // ─── POST / (Create Relay) ────────────────────────────────────────────────
  server.route({
    method: "POST",
    url: "/",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "createRelay",
      description: "Create a new relay with an initial auth method.",
      body: z.object({
        name: slugSchema({ min: 1, max: 32, field: "name" }),
        host: z.string().trim().min(1),
        authMethod: SettableAuthMethodInputSchema
      }),
      response: {
        200: RelayWithAuthMethodSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { authMethod: authMethodInput, ...rest } = req.body;
      const authMethodArg =
        authMethodInput.method === ResourceAuthMethodType.Aws
          ? {
              method: ResourceAuthMethodType.Aws as const,
              config: {
                allowedPrincipalArns: authMethodInput.allowedPrincipalArns,
                allowedAccountIds: authMethodInput.allowedAccountIds
              }
            }
          : { method: ResourceAuthMethodType.Token as const };

      const {
        relay,
        authMethod: view,
        canRevoke
      } = await relayService.createRelay({
        ...rest,
        authMethod: authMethodArg,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.RELAY_CREATE,
          metadata: { relayId: relay.id, name: relay.name }
        }
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.RESOURCE_AUTH_METHOD_CREATE,
          metadata: resourceAuthMethodAuditMetadata({
            resourceType: "relay",
            resourceId: relay.id,
            resourceName: relay.name,
            view
          })
        }
      });

      return { ...relay, canRevoke, authMethod: view };
    }
  });

  // ─── GET /:relayId ────────────────────────────────────────────────────────
  server.route({
    method: "GET",
    url: "/:relayId",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getRelay",
      params: z.object({ relayId: z.string().uuid() }),
      response: {
        200: RelayWithAuthMethodSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { relay, authMethod, canRevoke } = await relayService.getRelayDetails({
        relayId: req.params.relayId,
        actor: req.actor
      });

      return { ...relay, canRevoke, authMethod };
    }
  });

  // ─── GET /:relayId/gateways ─────────────────────────────────────────────
  server.route({
    method: "GET",
    url: "/:relayId/gateways",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "listRelayGateways",
      params: z.object({ relayId: z.string().uuid() }),
      response: {
        200: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            createdAt: z.date(),
            heartbeat: z.date().nullable().optional()
          })
        )
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      return relayService.getConnectedGateways({
        relayId: req.params.relayId,
        actor: req.actor
      });
    }
  });

  // ─── PATCH /:relayId ──────────────────────────────────────────────────────
  server.route({
    method: "PATCH",
    url: "/:relayId",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "updateRelay",
      params: z.object({ relayId: z.string().uuid() }),
      body: z.object({
        host: z.string().trim().min(1).optional(),
        authMethod: SettableAuthMethodInputSchema.optional()
      }),
      response: {
        200: RelayWithAuthMethodSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      let relay;

      if (req.body.host) {
        relay = await relayService.updateRelay({
          relayId: req.params.relayId,
          host: req.body.host,
          actor: req.actor
        });

        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.RELAY_UPDATE,
            metadata: { relayId: req.params.relayId, name: relay.name, host: req.body.host }
          }
        });
      } else {
        relay = await relayService.getOrgRelay({
          relayId: req.params.relayId,
          orgId: req.actor.orgId
        });
      }

      if (req.body.authMethod) {
        const authMethodInput = req.body.authMethod;
        const authMethodArg =
          authMethodInput.method === ResourceAuthMethodType.Aws
            ? {
                method: ResourceAuthMethodType.Aws as const,
                allowedPrincipalArns: authMethodInput.allowedPrincipalArns,
                allowedAccountIds: authMethodInput.allowedAccountIds
              }
            : { method: ResourceAuthMethodType.Token as const };

        const { authMethod: view } = await gatewayLoginService.setAuthMethod({
          resource: relayRef(req.params.relayId),
          authMethod: authMethodArg,
          actor: req.actor
        });

        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.RESOURCE_AUTH_METHOD_UPDATE,
            metadata: resourceAuthMethodAuditMetadata({
              resourceType: "relay",
              resourceId: req.params.relayId,
              resourceName: relay.name,
              view
            })
          }
        });

        const canRevoke = await gatewayLoginService.canRevoke({
          resource: relayRef(relay.id),
          tokenVersion: relay.tokenVersion,
          identityId: relay.identityId ?? null
        });
        return { ...relay, canRevoke, authMethod: view };
      }

      const view = await gatewayLoginService.getAuthMethodView({
        resource: relayRef(req.params.relayId),
        actor: req.actor
      });
      const canRevoke = await gatewayLoginService.canRevoke({
        resource: relayRef(relay.id),
        tokenVersion: relay.tokenVersion,
        identityId: relay.identityId ?? null
      });
      return { ...relay, canRevoke, authMethod: view };
    }
  });

  // ─── POST /:relayId/token-auth/generate-enrollment-token ──────────────────
  server.route({
    method: "POST",
    url: "/:relayId/token-auth/generate-enrollment-token",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "mintRelayEnrollmentToken",
      params: z.object({ relayId: z.string().uuid() }),
      response: {
        200: z.object({ token: z.string(), expiresAt: z.date() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const result = await gatewayLoginService.mintEnrollmentToken({
        resource: relayRef(req.params.relayId),
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.RELAY_ENROLLMENT_TOKEN_CREATE,
          metadata: { tokenId: result.id, name: result.resourceName }
        }
      });

      return { token: result.token, expiresAt: result.expiresAt };
    }
  });

  // ─── POST /:relayId/revoke ────────────────────────────────────────────────
  server.route({
    method: "POST",
    url: "/:relayId/revoke",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "revokeRelayAccess",
      params: z.object({ relayId: z.string().uuid() }),
      response: {
        200: z.object({ method: z.string() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const result = await gatewayLoginService.revokeAccess({
        resource: relayRef(req.params.relayId),
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.RESOURCE_AUTH_METHOD_REVOKE,
          metadata: {
            resourceType: "relay",
            resourceId: req.params.relayId,
            method: result.method,
            resourceName: result.resourceName
          }
        }
      });

      return { method: result.method };
    }
  });

  // ─── POST /login ──────────────────────────────────────────────────────────
  server.route({
    method: "POST",
    url: "/login",
    config: { rateLimit: loginRateLimit },
    schema: {
      operationId: "loginRelay",
      body: z.discriminatedUnion("method", [
        z.object({
          method: z.literal(ResourceAuthMethodType.Aws),
          relayId: z.string().uuid(),
          iamHttpRequestMethod: z.string().default("POST"),
          iamRequestBody: z.string(),
          iamRequestHeaders: z.string()
        }),
        z.object({
          method: z.literal(ResourceAuthMethodType.Token),
          token: z.string().min(1)
        })
      ]),
      response: {
        200: z.object({
          accessToken: z.string(),
          relayId: z.string(),
          tokenType: z.literal("Bearer")
        })
      }
    },
    handler: async (req) => {
      if (req.body.method === ResourceAuthMethodType.Aws) {
        try {
          const result = await gatewayLoginService.loginWithAws({
            resource: relayRef(req.body.relayId),
            iamHttpRequestMethod: req.body.iamHttpRequestMethod,
            iamRequestBody: req.body.iamRequestBody,
            iamRequestHeaders: req.body.iamRequestHeaders
          });

          await recordLoginAudit(
            result.orgId,
            result.resourceId,
            req,
            {
              type: EventType.RESOURCE_AUTH_METHOD_LOGIN,
              metadata: {
                resourceType: "relay",
                resourceId: result.resourceId,
                method: "aws",
                methodConfigId: result.configId,
                principalArn: result.principalArn,
                accountId: result.accountId
              }
            },
            UserAgentType.OTHER
          );

          return {
            accessToken: result.accessToken,
            relayId: result.resourceId,
            tokenType: "Bearer" as const
          };
        } catch (error) {
          const detail =
            error instanceof AuthenticationRefusedError
              ? (error.details as Record<string, unknown> | undefined)
              : undefined;
          if (error instanceof AuthenticationRefusedError && detail?.resourceId) {
            await recordLoginAudit(
              detail.orgId as string,
              detail.resourceId as string,
              req,
              {
                type: EventType.RESOURCE_AUTH_METHOD_LOGIN_FAILED,
                metadata: {
                  resourceType: "relay",
                  resourceId: detail.resourceId as string,
                  method: "aws",
                  reasonCode: detail.reasonCode as string,
                  message: error.message,
                  principalArn: detail.principalArn as string | undefined,
                  accountId: detail.accountId as string | undefined
                }
              },
              UserAgentType.OTHER
            );
          }
          throw error;
        }
      }

      const result = await gatewayLoginService.loginWithToken({
        token: req.body.token,
        expectedResourceType: ResourceType.Relay
      });

      await recordLoginAudit(
        result.orgId,
        result.resourceId,
        req,
        {
          type: EventType.RESOURCE_AUTH_METHOD_LOGIN,
          metadata: {
            resourceType: "relay",
            resourceId: result.resourceId,
            method: "token",
            methodConfigId: result.resourceId,
            enrollmentTokenId: result.enrollmentTokenId
          }
        },
        UserAgentType.CLI
      );

      return {
        accessToken: result.accessToken,
        relayId: result.resourceId,
        tokenType: "Bearer" as const
      };
    }
  });

  // ─── POST /connect ────────────────────────────────────────────────────────
  server.route({
    method: "POST",
    url: "/connect",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "connectRelay",
      response: {
        200: z.object({
          relayId: z.string(),
          pki: z.object({
            serverCertificate: z.string(),
            serverPrivateKey: z.string(),
            clientCertificateChain: z.string()
          }),
          ssh: z.object({
            serverCertificate: z.string(),
            serverPrivateKey: z.string(),
            clientCAPublicKey: z.string()
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.RELAY_ACCESS_TOKEN]),
    handler: async (req) => {
      const certs = await relayService.connectRelay({ relayId: req.actor.id });

      return {
        relayId: req.actor.id,
        ...certs
      };
    }
  });

  // ─── POST /heartbeat ──────────────────────────────────────────────────────
  server.route({
    method: "POST",
    url: "/heartbeat",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "relayHeartbeat",
      response: {
        200: z.object({ message: z.string() })
      }
    },
    onRequest: verifyAuth([AuthMode.RELAY_ACCESS_TOKEN]),
    handler: async (req) => {
      await relayService.heartbeatRelay({ relayId: req.actor.id });
      return { message: "Successfully triggered heartbeat" };
    }
  });
};
