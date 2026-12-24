import { z } from "zod";

import { RelaysSchema } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TRelayV1RouterDeps } from "./types";

export const registerRelayV1Router = async (
  server: FastifyZodProvider,
  { relayService, auditLogRecorderService }: TRelayV1RouterDeps
) => {
  const appCfg = getConfig();

  server.route({
    method: "POST",
    url: "/register-instance-relay",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "registerInstanceRelay",
      body: z.object({
        host: z.string().max(255),
        name: slugSchema({ min: 1, max: 32, field: "name" })
      }),
      response: {
        200: z.object({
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
    onRequest: (req, _, next) => {
      const authHeader = req.headers.authorization;

      if (appCfg.RELAY_AUTH_SECRET && authHeader) {
        const expectedHeader = `Bearer ${appCfg.RELAY_AUTH_SECRET}`;
        if (
          authHeader.length === expectedHeader.length &&
          crypto.nativeCrypto.timingSafeEqual(Buffer.from(authHeader), Buffer.from(expectedHeader))
        ) {
          return next();
        }
      }

      throw new AuthenticationRefusedError({
        message: "Invalid relay auth secret"
      });
    },
    handler: async (req) => {
      return relayService.registerRelay({
        ...req.body
      });
    }
  });

  server.route({
    method: "POST",
    url: "/register-org-relay",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "registerOrgRelay",
      body: z.object({
        host: z.string().max(255),
        name: slugSchema({ min: 1, max: 32, field: "name" })
      }),
      response: {
        200: z.object({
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
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      return relayService.registerRelay({
        ...req.body,
        actor: req.actor
      });
    }
  });

  server.route({
    method: "GET",
    url: "/",
    schema: {
      hide: false,
      operationId: "getRelays",
      response: {
        200: RelaysSchema.array()
      }
    },
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([
      AuthMode.JWT,
      AuthMode.IDENTITY_ACCESS_TOKEN,
      AuthMode.GATEWAY_ACCESS_TOKEN,
      AuthMode.OAUTH
    ]),
    handler: async (req) => {
      return relayService.getRelays({
        actor: req.actor
      });
    }
  });

  server.route({
    method: "DELETE",
    url: "/:id",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteRelay",
      params: z.object({
        id: z.string()
      }),
      response: {
        200: RelaysSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const relay = await relayService.deleteRelay({
        id: req.params.id,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.RELAY_DELETE,
          metadata: { relayId: relay.id, name: relay.name }
        }
      });

      return relay;
    }
  });

  server.route({
    method: "POST",
    url: "/heartbeat-instance-relay",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "heartbeatInstanceRelay",
      body: z.object({
        name: slugSchema({ min: 1, max: 32, field: "name" })
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: (req, _, next) => {
      const authHeader = req.headers.authorization;

      if (!appCfg.RELAY_AUTH_SECRET) {
        throw new AuthenticationRefusedError({
          message: "Relay authentication not configured"
        });
      }

      if (!authHeader) {
        throw new AuthenticationRefusedError({
          message: "Missing authorization header"
        });
      }

      const expectedHeader = `Bearer ${appCfg.RELAY_AUTH_SECRET}`;
      if (
        authHeader.length === expectedHeader.length &&
        crypto.nativeCrypto.timingSafeEqual(Buffer.from(authHeader), Buffer.from(expectedHeader))
      ) {
        return next();
      }

      throw new AuthenticationRefusedError({
        message: "Invalid relay auth secret"
      });
    },
    handler: async (req) => {
      await relayService.heartbeat({
        name: req.body.name
      });

      return { message: "Successfully triggered heartbeat" };
    }
  });

  server.route({
    method: "POST",
    url: "/heartbeat-org-relay",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "heartbeatOrgRelay",
      body: z.object({
        name: slugSchema({ min: 1, max: 32, field: "name" })
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      await relayService.heartbeat({
        name: req.body.name,
        actor: req.actor
      });

      return { message: "Successfully triggered heartbeat" };
    }
  });
};
