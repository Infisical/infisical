import { z } from "zod";

import { RootKeyEncryptionStrategy } from "@app/domains/platform/kms-core/ce/module";
import { ENCRYPTION_KEY_ROTATION } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText } from "@app/server/lib/schemas";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";

import { TInstanceEncryptionRouterDeps } from "./types";

// Mounted at /api/v1/admin beside the legacy admin router.
export const registerInstanceEncryptionRouter = async (
  server: FastifyZodProvider,
  { instanceEncryptionService, kmsRootKeyService }: TInstanceEncryptionRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/encryption-strategies",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getAdminEncryptionStrategies",
      response: {
        200: z.object({
          strategies: z
            .object({
              strategy: z.nativeEnum(RootKeyEncryptionStrategy),
              enabled: z.boolean()
            })
            .array()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async () => {
      const encryptionDetails = await kmsRootKeyService.listEncryptionStrategies();
      return encryptionDetails;
    }
  });

  server.route({
    method: "PATCH",
    url: "/encryption-strategies",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateAdminEncryptionStrategy",
      body: z.object({
        strategy: z.nativeEnum(RootKeyEncryptionStrategy)
      })
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      await instanceEncryptionService.changeStrategy(req.body.strategy);
    }
  });

  server.route({
    method: "GET",
    url: "/encryption/root-key",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getAdminEncryptionRootKey",
      description: ENCRYPTION_KEY_ROTATION.ROOT_KEY.description,
      response: {
        200: z.object({
          rootKey: z.object({
            encryptionStrategy: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.encryptionStrategy),
            active: z.object({
              label: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.active.label),
              name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.active.name),
              activatedAt: z.date().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.active.activatedAt)
            }),
            staged: z
              .object({
                label: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.staged.label),
                name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.staged.name),
                createdAt: z.date().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.staged.createdAt)
              })
              .nullable()
              .describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.staged.description),
            expiring: z
              .object({
                label: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.label),
                name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.name),
                supersededAt: z.date().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.supersededAt),
                lastResolvedAt: z.date().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.lastResolvedAt),
                expiresAt: z.date().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.expiresAt)
              })
              .nullable()
              .describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.description)
          })
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async () => {
      const rootKey = await kmsRootKeyService.getRootKey();

      return { rootKey };
    }
  });

  server.route({
    method: "GET",
    url: "/encryption/root-key/rotations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminEncryptionKeyRotations",
      description: ENCRYPTION_KEY_ROTATION.ROTATIONS.description,
      querystring: z.object({
        offset: z.coerce.number().int().min(0).default(0).describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.offset),
        limit: z.coerce.number().int().min(1).max(100).default(20).describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.limit)
      }),
      response: {
        200: z.object({
          rotations: z
            .object({
              label: z.string().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.label),
              name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.name),
              activatedAt: z.date().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.activatedAt),
              supersededAt: z.date().nullable().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.supersededAt),
              retiredAt: z.date().nullable().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.retiredAt)
            })
            .array(),
          totalCount: z.number().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.totalCount)
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      return kmsRootKeyService.listRotations({
        offset: req.query.offset,
        limit: req.query.limit
      });
    }
  });

  server.route({
    method: "POST",
    url: "/encryption/root-key/rotations",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createAdminEncryptionKeyRotation",
      description: ENCRYPTION_KEY_ROTATION.CREATE.description,
      body: z.object({
        replaceStaged: z.boolean().default(false).describe(ENCRYPTION_KEY_ROTATION.CREATE.replaceStaged),
        name: auditSafeText(z.string().trim().max(64))
          .nullable()
          .optional()
          .describe(ENCRYPTION_KEY_ROTATION.CREATE.name)
      }),
      response: {
        201: z.object({
          rotation: z.object({
            label: z.string().describe(ENCRYPTION_KEY_ROTATION.CREATE.label),
            name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.CREATE.name),
            key: z.string().describe(ENCRYPTION_KEY_ROTATION.CREATE.key),
            removesExpiringKey: z
              .object({
                label: z.string().nullable(),
                name: z.string().nullable(),
                lastResolvedAt: z.date().nullable()
              })
              .optional()
              .describe(ENCRYPTION_KEY_ROTATION.CREATE.removesExpiringKey)
          })
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      const rotation = await kmsRootKeyService.createRotation({
        replaceStaged: req.body.replaceStaged,
        name: req.body.name
      });

      // The key appears here and nowhere else, so it must not be cached along the way.
      void res.header("Cache-Control", "no-store");
      void res.status(201);
      return { rotation };
    }
  });

  server.route({
    method: "PATCH",
    url: "/encryption/root-key/rotations/:label",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateAdminEncryptionKeyRotation",
      description: ENCRYPTION_KEY_ROTATION.UPDATE.description,
      params: z.object({
        label: z.string().trim().min(1).max(64).describe(ENCRYPTION_KEY_ROTATION.UPDATE.label)
      }),
      body: z.object({
        name: auditSafeText(z.string().trim().max(64)).nullable().describe(ENCRYPTION_KEY_ROTATION.UPDATE.name)
      }),
      response: {
        200: z.object({
          rotation: z.object({
            label: z.string().describe(ENCRYPTION_KEY_ROTATION.UPDATE.label),
            name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.UPDATE.name)
          })
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const rotation = await kmsRootKeyService.updateKeyName({
        label: req.params.label,
        name: req.body.name
      });

      return { rotation };
    }
  });

  server.route({
    method: "DELETE",
    url: "/encryption/root-key/staged",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminStagedEncryptionKey",
      description: ENCRYPTION_KEY_ROTATION.DELETE_STAGED.description,
      body: z.object({
        label: z.string().trim().min(1).max(64).describe(ENCRYPTION_KEY_ROTATION.DELETE_STAGED.label)
      })
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      await kmsRootKeyService.deleteStagedKey({
        label: req.body.label
      });

      void res.status(204);
    }
  });

  server.route({
    method: "DELETE",
    url: "/encryption/root-key/expiring",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminExpiringEncryptionKey",
      description: ENCRYPTION_KEY_ROTATION.DELETE_EXPIRING.description,
      body: z.object({
        label: z.string().trim().min(1).max(64).describe(ENCRYPTION_KEY_ROTATION.DELETE_EXPIRING.label),
        force: z.boolean().default(false).describe(ENCRYPTION_KEY_ROTATION.DELETE_EXPIRING.force)
      })
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      await kmsRootKeyService.deleteExpiringKey({
        label: req.body.label,
        force: req.body.force
      });

      void res.status(204);
    }
  });
};
