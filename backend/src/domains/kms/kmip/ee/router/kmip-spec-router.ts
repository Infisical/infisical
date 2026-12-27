import type { FastifyRequest } from "fastify";
import z from "zod";

import { KmsKeysSchema } from "@app/db/schemas";
import { AuthenticationRefusedError, EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { EventType, type TAuditLogEvent } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TKmipSpecRouterDeps } from "./types";

const readSessionHeaders = (headers: Record<string, string | string[] | undefined>) => {
  const serverCertificateSerialNumber = headers["x-kmip-server-certificate-serial-number"] as string;
  if (!serverCertificateSerialNumber) {
    throw new PermissionDeniedError({ message: "Missing server certificate serial number from request" });
  }
  const clientCertificateSerialNumber = headers["x-kmip-client-certificate-serial-number"] as string;
  if (!clientCertificateSerialNumber) {
    throw new PermissionDeniedError({ message: "Missing client certificate serial number from request" });
  }
  const clientId = headers["x-kmip-client-id"] as string;
  if (!clientId) throw new PermissionDeniedError({ message: "Missing client ID from request" });
  const projectId = headers["x-kmip-project-id"] as string;
  if (!projectId) throw new PermissionDeniedError({ message: "Missing project ID from request" });
  // Refused here because Postgres would fail on a non-UUID id.
  if (!isUuidV4(clientId)) throw new EntityNotFoundError({ message: "KMIP client cannot be found." });

  return { clientId, projectId, clientCertificateSerialNumber, serverCertificateSerialNumber };
};

export const registerKmipSpecRouter = async (
  server: FastifyZodProvider,
  { kmipOperationService, auditLogRecorderService }: TKmipSpecRouterDeps
) => {
  server.decorateRequest("kmipUser");

  server.addHook("onRequest", async (req) => {
    // This hook runs before each route's verifyAuth, so it has to refuse an anonymous caller itself.
    if (!req.auth) throw new AuthenticationRefusedError({ message: "Token missing" });

    const session = readSessionHeaders(req.headers);
    const { clientName } = await kmipOperationService.verifySession({ actor: req.actor, ...session });

    req.kmipUser = {
      projectId: session.projectId,
      clientId: session.clientId,
      name: clientName
    };
  });

  // The actor is the KMIP client, not the KMIP server whose token made the request.
  const recordOperation = (req: FastifyRequest, event: TAuditLogEvent) =>
    auditLogRecorderService.record(req.actor, {
      projectId: req.kmipUser.projectId,
      actor: {
        type: ActorType.KMIP_CLIENT,
        metadata: {
          clientId: req.kmipUser.clientId,
          name: req.kmipUser.name
        }
      },
      event
    });

  server.route({
    method: "POST",
    url: "/create",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "kmipCreate",
      description: "KMIP endpoint for creating managed objects",
      body: z.object({
        algorithm: z.nativeEnum(SymmetricKeyAlgorithm)
      }),
      response: {
        200: KmsKeysSchema
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.KMIP_SERVER_ACCESS_TOKEN]),
    handler: async (req) => {
      const object = await kmipOperationService.create({
        ...req.kmipUser,
        actor: req.actor,
        algorithm: req.body.algorithm
      });

      await recordOperation(req, {
        type: EventType.KMIP_OPERATION_CREATE,
        metadata: { id: object.id, algorithm: req.body.algorithm }
      });

      return object;
    }
  });

  server.route({
    method: "POST",
    url: "/get",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "kmipGet",
      description: "KMIP endpoint for getting managed objects",
      body: z.object({
        id: z.string().uuid()
      }),
      response: {
        200: z.object({
          id: z.string(),
          value: z.string(),
          algorithm: z.string(),
          kmipMetadata: z.record(z.any()).nullish()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.KMIP_SERVER_ACCESS_TOKEN]),
    handler: async (req) => {
      const object = await kmipOperationService.get({
        ...req.kmipUser,
        actor: req.actor,
        id: req.body.id
      });

      await recordOperation(req, {
        type: EventType.KMIP_OPERATION_GET,
        metadata: { id: object.id }
      });

      return object;
    }
  });

  server.route({
    method: "POST",
    url: "/get-attributes",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "kmipGetAttributes",
      description: "KMIP endpoint for getting attributes of managed object",
      body: z.object({
        id: z.string().uuid()
      }),
      response: {
        200: z.object({
          id: z.string(),
          algorithm: z.string(),
          isActive: z.boolean(),
          createdAt: z.date(),
          updatedAt: z.date(),
          kmipMetadata: z.record(z.any()).nullish()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.KMIP_SERVER_ACCESS_TOKEN]),
    handler: async (req) => {
      const object = await kmipOperationService.getAttributes({
        ...req.kmipUser,
        actor: req.actor,
        id: req.body.id
      });

      await recordOperation(req, {
        type: EventType.KMIP_OPERATION_GET_ATTRIBUTES,
        metadata: { id: object.id }
      });

      return object;
    }
  });

  server.route({
    method: "POST",
    url: "/destroy",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "kmipDestroy",
      description: "KMIP endpoint for destroying managed objects",
      body: z.object({
        id: z.string().uuid()
      }),
      response: {
        200: z.object({
          id: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.KMIP_SERVER_ACCESS_TOKEN]),
    handler: async (req) => {
      const object = await kmipOperationService.destroy({
        ...req.kmipUser,
        actor: req.actor,
        id: req.body.id
      });

      await recordOperation(req, {
        type: EventType.KMIP_OPERATION_DESTROY,
        metadata: { id: object.id }
      });

      return object;
    }
  });

  server.route({
    method: "POST",
    url: "/activate",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "kmipActivate",
      description: "KMIP endpoint for activating managed object",
      body: z.object({
        id: z.string().uuid()
      }),
      response: {
        200: z.object({
          id: z.string(),
          isActive: z.boolean()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.KMIP_SERVER_ACCESS_TOKEN]),
    handler: async (req) => {
      const object = await kmipOperationService.activate({
        ...req.kmipUser,
        actor: req.actor,
        id: req.body.id
      });

      await recordOperation(req, {
        type: EventType.KMIP_OPERATION_ACTIVATE,
        metadata: { id: object.id }
      });

      return object;
    }
  });

  server.route({
    method: "POST",
    url: "/revoke",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "kmipRevoke",
      description: "KMIP endpoint for revoking managed object",
      body: z.object({
        id: z.string().uuid()
      }),
      response: {
        200: z.object({
          id: z.string(),
          updatedAt: z.date()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.KMIP_SERVER_ACCESS_TOKEN]),
    handler: async (req) => {
      const object = await kmipOperationService.revoke({
        ...req.kmipUser,
        actor: req.actor,
        id: req.body.id
      });

      await recordOperation(req, {
        type: EventType.KMIP_OPERATION_REVOKE,
        metadata: { id: object.id }
      });

      return object;
    }
  });

  server.route({
    method: "POST",
    url: "/locate",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "kmipLocate",
      description: "KMIP endpoint for locating managed objects",
      response: {
        200: z.object({
          objects: z
            .object({
              id: z.string(),
              name: z.string(),
              isActive: z.boolean(),
              algorithm: z.string(),
              createdAt: z.date(),
              updatedAt: z.date(),
              kmipMetadata: z.record(z.any()).nullish()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.KMIP_SERVER_ACCESS_TOKEN]),
    handler: async (req) => {
      const objects = await kmipOperationService.locate({
        ...req.kmipUser,
        actor: req.actor
      });

      await recordOperation(req, {
        type: EventType.KMIP_OPERATION_LOCATE,
        metadata: { ids: objects.map((obj) => obj.id) }
      });

      return { objects };
    }
  });

  server.route({
    method: "POST",
    url: "/register",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "kmipRegister",
      description: "KMIP endpoint for registering managed object",
      body: z.object({
        key: z.string(),
        name: z.string(),
        algorithm: z.nativeEnum(SymmetricKeyAlgorithm),
        kmipMetadata: z.record(z.any()).nullish()
      }),
      response: {
        200: z.object({
          id: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.KMIP_SERVER_ACCESS_TOKEN]),
    handler: async (req) => {
      const object = await kmipOperationService.register({
        ...req.kmipUser,
        ...req.body,
        actor: req.actor
      });

      await recordOperation(req, {
        type: EventType.KMIP_OPERATION_REGISTER,
        metadata: { id: object.id, algorithm: req.body.algorithm, name: object.name }
      });

      return object;
    }
  });
};
