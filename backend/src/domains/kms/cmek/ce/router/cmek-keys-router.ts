import { z } from "zod";

import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { KmsKeyOrderBy, KmsKeyUsage, TKmsKeyAlgorithm } from "@app/domains/platform/kms-core/ce/module";
import { ApiDocsTags, KMS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { isBase64 } from "@app/lib/base64";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { crypto } from "@app/lib/crypto/cryptography";
import { OrderByDirection } from "@app/lib/types";
import { publicJwksLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import {
  ALGORITHMS_BY_KEY_USAGE,
  CmekSchema,
  DeprecatedEncryptionAlgorithmSchema,
  KeyAlgorithmSchema,
  KeyDescriptionSchema,
  KeyNameSchema,
  toCmekResponse
} from "./schemas";
import { TCmekKeysRouterDeps } from "./types";

// Short, so unpublishing a key reaches verifiers' caches within minutes.
const JWKS_CACHE_CONTROL = "public, max-age=300";

// Mounted at /api/v1/kms.
export const registerCmekKeysRouter = async (
  server: FastifyZodProvider,
  { cmekKeysService, auditLogRecorderService, telemetry, siteUrl }: TCmekKeysRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/keys",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "createKmsKey",
      tags: [ApiDocsTags.KmsKeys],
      description: "Create KMS key",
      body: z
        .object({
          projectId: z.string().describe(KMS.CREATE_KEY.projectId),
          name: KeyNameSchema.describe(KMS.CREATE_KEY.name),
          description: KeyDescriptionSchema.describe(KMS.CREATE_KEY.description),
          keyUsage: z
            .nativeEnum(KmsKeyUsage)
            .optional()
            .default(KmsKeyUsage.ENCRYPT_DECRYPT)
            .describe(KMS.CREATE_KEY.type),
          algorithm: KeyAlgorithmSchema.optional().describe(KMS.CREATE_KEY.algorithm),
          encryptionAlgorithm: DeprecatedEncryptionAlgorithmSchema,
          isExportable: z.boolean().optional().default(true).describe(KMS.CREATE_KEY.isExportable),
          hasDeleteProtection: z.boolean().optional().default(false).describe(KMS.CREATE_KEY.hasDeleteProtection),
          isPublicKeyPublished: z.boolean().optional().default(false).describe(KMS.CREATE_KEY.isPublicKeyPublished)
        })
        .superRefine((data, ctx) => {
          const algorithm = data.algorithm ?? data.encryptionAlgorithm ?? SymmetricKeyAlgorithm.AES_GCM_256;
          const { algorithms, label } = ALGORITHMS_BY_KEY_USAGE[data.keyUsage];
          if (!algorithms.includes(algorithm)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `algorithm must be a valid ${label}. Valid options are: ${algorithms.join(", ")}`
            });
          }
        }),
      response: {
        200: z.object({
          key: CmekSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        body: { projectId, name, description, keyUsage, isExportable, hasDeleteProtection, isPublicKeyPublished },
        actor
      } = req;

      const algorithm = (req.body.algorithm ??
        req.body.encryptionAlgorithm ??
        SymmetricKeyAlgorithm.AES_GCM_256) as TKmsKeyAlgorithm;

      const cmek = await cmekKeysService.createCmek({
        projectId,
        name,
        description,
        encryptionAlgorithm: algorithm,
        keyUsage,
        isExportable,
        hasDeleteProtection,
        isPublicKeyPublished,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CREATE_CMEK,
          metadata: {
            keyId: cmek.id,
            name,
            description,
            encryptionAlgorithm: algorithm,
            isExportable,
            hasDeleteProtection,
            isPublicKeyPublished
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.CmekCreated,
        organizationId: actor.orgId,
        properties: {
          keyId: cmek.id,
          projectId,
          encryptionAlgorithm: algorithm,
          keyUsage
        }
      });

      return { key: toCmekResponse(cmek, siteUrl) };
    }
  });

  server.route({
    method: "PATCH",
    url: "/keys/:keyId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "updateKmsKey",
      tags: [ApiDocsTags.KmsKeys],
      description: "Update KMS key",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.UPDATE_KEY.keyId)
      }),
      body: z
        .object({
          name: KeyNameSchema.optional().describe(KMS.UPDATE_KEY.name),
          isDisabled: z.boolean().optional().describe(KMS.UPDATE_KEY.isDisabled),
          description: KeyDescriptionSchema.describe(KMS.UPDATE_KEY.description),
          hasDeleteProtection: z.boolean().optional().describe(KMS.UPDATE_KEY.hasDeleteProtection),
          isPublicKeyPublished: z.boolean().optional().describe(KMS.UPDATE_KEY.isPublicKeyPublished)
        })
        .refine((body) => Object.values(body).some((value) => value !== undefined), "At least one field is required"),
      response: {
        200: z.object({
          key: CmekSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        body,
        actor
      } = req;

      const cmek = await cmekKeysService.updateCmek({ keyId, ...body, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId: cmek.projectId!,
        event: {
          type: EventType.UPDATE_CMEK,
          metadata: {
            keyId,
            keyName: cmek.name,
            ...body
          }
        }
      });

      return { key: toCmekResponse(cmek, siteUrl) };
    }
  });

  server.route({
    method: "POST",
    url: "/keys/:keyId/rotate",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "rotateKmsKey",
      tags: [ApiDocsTags.KmsKeys],
      description:
        "Rotate KMS key. Generates new key material for the key and increments its version. Previous key material is retained so existing ciphertexts remain decryptable; new encrypt operations use the new material. Only supported for encrypt-decrypt keys.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.ROTATE_KEY.keyId)
      }),
      response: {
        200: z.object({
          key: CmekSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        actor
      } = req;

      const cmek = await cmekKeysService.rotateCmek({ keyId, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId: cmek.projectId!,
        event: {
          type: EventType.ROTATE_CMEK,
          metadata: {
            keyId,
            version: cmek.version
          }
        }
      });

      return { key: toCmekResponse(cmek, siteUrl) };
    }
  });

  server.route({
    method: "DELETE",
    url: "/keys/:keyId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "deleteKmsKey",
      tags: [ApiDocsTags.KmsKeys],
      description: "Delete KMS key",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.DELETE_KEY.keyId)
      }),
      response: {
        200: z.object({
          key: CmekSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        actor
      } = req;

      const cmek = await cmekKeysService.deleteCmek({ keyId, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId: cmek.projectId!,
        event: {
          type: EventType.DELETE_CMEK,
          metadata: {
            keyId
          }
        }
      });

      return { key: toCmekResponse(cmek, siteUrl) };
    }
  });

  server.route({
    method: "GET",
    url: "/keys",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listKmsKeys",
      tags: [ApiDocsTags.KmsKeys],
      description: "List KMS keys",
      querystring: z.object({
        projectId: z.string().describe(KMS.LIST_KEYS.projectId),
        offset: z.coerce.number().min(0).optional().default(0).describe(KMS.LIST_KEYS.offset),
        limit: z.coerce.number().min(1).max(100).optional().default(100).describe(KMS.LIST_KEYS.limit),
        orderBy: z.nativeEnum(KmsKeyOrderBy).optional().default(KmsKeyOrderBy.Name).describe(KMS.LIST_KEYS.orderBy),
        orderDirection: z
          .nativeEnum(OrderByDirection)
          .optional()
          .default(OrderByDirection.ASC)
          .describe(KMS.LIST_KEYS.orderDirection),
        search: z.string().trim().optional().describe(KMS.LIST_KEYS.search)
      }),
      response: {
        200: z.object({
          keys: CmekSchema.array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        query: { projectId, ...dto },
        actor
      } = req;

      const { cmeks, totalCount } = await cmekKeysService.listCmeks({
        projectId,
        ...dto,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.GET_CMEKS,
          metadata: {
            keyIds: cmeks.map((key) => key.id)
          }
        }
      });

      return {
        keys: cmeks.map((cmek) => toCmekResponse(cmek, siteUrl)),
        totalCount
      };
    }
  });

  server.route({
    method: "GET",
    url: "/keys/:keyId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getKmsKeyById",
      tags: [ApiDocsTags.KmsKeys],
      description: "Get KMS key by ID",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.GET_KEY_BY_ID.keyId)
      }),
      response: {
        200: z.object({
          key: CmekSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        actor
      } = req;

      const key = await cmekKeysService.getCmekById({ keyId, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId: key.projectId!,
        event: {
          type: EventType.GET_CMEK,
          metadata: {
            keyId: key.id
          }
        }
      });

      return { key: toCmekResponse(key, siteUrl) };
    }
  });

  server.route({
    method: "GET",
    url: "/keys/key-name/:keyName",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getKmsKeyByName",
      tags: [ApiDocsTags.KmsKeys],
      description: "Get KMS key by name",
      params: z.object({
        keyName: slugSchema({ field: "Key name" }).describe(KMS.GET_KEY_BY_NAME.keyName)
      }),
      querystring: z.object({
        projectId: z.string().min(1, "Project ID is required").describe(KMS.GET_KEY_BY_NAME.projectId)
      }),
      response: {
        200: z.object({
          key: CmekSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyName },
        query: { projectId },
        actor
      } = req;

      const key = await cmekKeysService.getCmekByName({
        name: keyName,
        projectId,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: key.projectId!,
        event: {
          type: EventType.GET_CMEK,
          metadata: {
            keyId: key.id
          }
        }
      });

      return { key: toCmekResponse(key, siteUrl) };
    }
  });

  server.route({
    method: "GET",
    url: "/keys/:keyId/public-key",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getKmsKeyPublicKey",
      tags: [ApiDocsTags.KmsSigning],
      description:
        "Get the public key for an asymmetric KMS key (sign-verify or encapsulate-decapsulate). Returns the SubjectPublicKeyInfo (SPKI) DER public key as a base64-encoded string.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.GET_PUBLIC_KEY.keyId)
      }),
      response: {
        200: z.object({
          publicKey: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        actor
      } = req;

      const { publicKey, projectId, keyName } = await cmekKeysService.getPublicKey({ keyId, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_GET_PUBLIC_KEY,
          metadata: {
            keyId,
            keyName
          }
        }
      });

      return { publicKey };
    }
  });

  // Unauthenticated and shaped by RFC 7517 rather than the house envelope, because verifiers fetch it directly.
  server.route({
    method: "GET",
    url: "/keys/:keyId/jwks.json",
    config: {
      rateLimit: publicJwksLimit
    },
    schema: {
      hide: false,
      operationId: "getKmsKeyPublicJwks",
      tags: [ApiDocsTags.KmsSigning],
      description:
        "Get a key's published public key as a JWKS. Requires no authentication, so verifiers can fetch it directly. Returns 404 unless the key's public key is published and the key is enabled.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.GET_JWKS.keyId)
      }),
      response: {
        200: z.object({
          keys: z
            .object({
              kty: z.string().describe(KMS.GET_JWKS.kty),
              use: z.string().describe(KMS.GET_JWKS.use),
              kid: z.string().describe(KMS.GET_JWKS.kid),
              alg: z.string().optional().describe(KMS.GET_JWKS.alg),
              n: z.string().optional().describe(KMS.GET_JWKS.n),
              e: z.string().optional().describe(KMS.GET_JWKS.e),
              crv: z.string().optional().describe(KMS.GET_JWKS.crv),
              x: z.string().optional().describe(KMS.GET_JWKS.x),
              y: z.string().optional().describe(KMS.GET_JWKS.y)
            })
            .array()
            .describe(KMS.GET_JWKS.keys)
        }),
        304: z.void()
      }
    },
    handler: async (req, reply) => {
      const jwks = await cmekKeysService.getPublicJwks(req.params.keyId);
      const etag = `"${crypto.nativeCrypto.createHash("sha256").update(JSON.stringify(jwks)).digest("base64url")}"`;

      void reply.header("Cache-Control", JWKS_CACHE_CONTROL).header("ETag", etag);

      if (req.headers["if-none-match"]?.split(",").some((tag) => tag.trim() === etag)) {
        return reply.code(304).send();
      }

      return jwks;
    }
  });

  server.route({
    method: "GET",
    url: "/keys/:keyId/private-key",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getKmsKeyPrivateKey",
      tags: [ApiDocsTags.KmsKeys],
      description:
        "Export the private key (or key material) for a KMS key. For asymmetric keys (sign-verify or encapsulate-decapsulate), the private key is returned. For symmetric and MAC keys, the key material is returned.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.GET_PRIVATE_KEY.keyId)
      }),
      response: {
        200: z.object({
          privateKey: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        actor
      } = req;

      const { privateKey, projectId, keyName } = await cmekKeysService.exportPrivateKey({ keyId, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_GET_PRIVATE_KEY,
          metadata: {
            keyId,
            keyName
          }
        }
      });

      return { privateKey };
    }
  });

  server.route({
    method: "POST",
    url: "/keys/bulk-import",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "bulkImportKmsKeys",
      tags: [ApiDocsTags.KmsKeys],
      description: "Bulk import KMS keys with provided key material into a project.",
      body: z.object({
        projectId: z.string().uuid(),
        keys: z
          .array(
            z
              .object({
                name: KeyNameSchema,
                keyUsage: z.nativeEnum(KmsKeyUsage),
                algorithm: KeyAlgorithmSchema.optional(),
                encryptionAlgorithm: DeprecatedEncryptionAlgorithmSchema,
                keyMaterial: z.string().min(1),
                isExportable: z.boolean().optional().default(true).describe(KMS.CREATE_KEY.isExportable),
                hasDeleteProtection: z.boolean().optional().default(false).describe(KMS.CREATE_KEY.hasDeleteProtection)
              })
              .superRefine((data, ctx) => {
                const algorithm = data.algorithm ?? data.encryptionAlgorithm;
                if (!algorithm) {
                  ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["algorithm"],
                    message: "algorithm is required"
                  });
                  return;
                }
                const { algorithms, kind } = ALGORITHMS_BY_KEY_USAGE[data.keyUsage];
                if (!algorithms.includes(algorithm)) {
                  ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `algorithm must be ${kind} for ${data.keyUsage} keys`
                  });
                }
                if (!isBase64(data.keyMaterial)) {
                  ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["keyMaterial"],
                    message: "keyMaterial must be base64 encoded"
                  });
                }
              })
          )
          .min(1)
          .max(100)
      }),
      response: {
        200: z.object({
          keys: z.array(z.object({ id: z.string(), name: z.string() })),
          errors: z.array(z.object({ name: z.string(), message: z.string() }))
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        body: { projectId, keys },
        actor
      } = req;

      const { keys: importedKeys, errors } = await cmekKeysService.bulkImportKeys({
        projectId,
        keys: keys.map((k) => ({
          name: k.name,
          algorithm: (k.algorithm ?? k.encryptionAlgorithm)! as TKmsKeyAlgorithm,
          keyUsage: k.keyUsage,
          keyMaterial: k.keyMaterial,
          isExportable: k.isExportable,
          hasDeleteProtection: k.hasDeleteProtection
        })),
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_BULK_IMPORT_KEYS,
          metadata: {
            keyNames: importedKeys.map((k) => k.name),
            failedKeyNames: errors.map((e) => e.name),
            projectId
          }
        }
      });

      return { keys: importedKeys, errors };
    }
  });

  server.route({
    method: "POST",
    url: "/keys/bulk-export-private-keys",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "bulkExportKmsKeyPrivateKeys",
      tags: [ApiDocsTags.KmsKeys],
      description:
        "Bulk export multiple KMS keys. For asymmetric keys (sign-verify or encapsulate-decapsulate), both private and public keys are returned. For symmetric and MAC keys, the key material is returned.",
      body: z.object({
        keyIds: z.array(z.string().uuid().describe(KMS.BULK_EXPORT_PRIVATE_KEYS.keyIds)).min(1).max(100)
      }),
      response: {
        200: z.object({
          keys: z.array(
            z.object({
              keyId: z.string(),
              name: z.string(),
              keyUsage: z.string(),
              algorithm: z.string(),
              privateKey: z.string(),
              publicKey: z.string().optional()
            })
          )
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        body: { keyIds },
        actor
      } = req;

      const { keys, projectId } = await cmekKeysService.bulkExportPrivateKeys({
        keyIds,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_BULK_EXPORT_PRIVATE_KEYS,
          metadata: {
            keys: keys.map((k) => ({ keyId: k.keyId, name: k.name }))
          }
        }
      });

      return { keys };
    }
  });
};
