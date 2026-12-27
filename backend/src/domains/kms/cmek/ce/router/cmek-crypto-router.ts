import { z } from "zod";

import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, KMS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { HmacAlgorithm } from "@app/lib/crypto/hmac";
import { KemAlgorithm } from "@app/lib/crypto/kem";
import { SigningAlgorithm } from "@app/lib/crypto/sign";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import {
  CiphertextBase64Schema,
  DataBase64Schema,
  KemCiphertextBase64Schema,
  KemWrappedKeyBase64Schema,
  KemWrapPlaintextBase64Schema,
  MacBase64Schema,
  SignatureBase64Schema
} from "./schemas";
import { TCmekCryptoRouterDeps } from "./types";

// A 1MB payload is ~1.37MB once base64 encoded, plus the JSON envelope, so the raw request body exceeds
// Fastify's 1MB default bodyLimit. Override per-route so the body isn't rejected before schema validation runs.
const KMS_PAYLOAD_BODY_LIMIT_BYTES = 2 * 1024 * 1024;

// Mounted at /api/v1/kms.
export const registerCmekCryptoRouter = async (
  server: FastifyZodProvider,
  { cmekCryptoService, auditLogRecorderService, telemetry }: TCmekCryptoRouterDeps
) => {
  server.route({
    method: "POST",
    bodyLimit: KMS_PAYLOAD_BODY_LIMIT_BYTES,
    url: "/keys/:keyId/encrypt",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "encryptWithKmsKey",
      tags: [ApiDocsTags.KmsEncryption],
      description: "Encrypt data with KMS key",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.ENCRYPT.keyId)
      }),
      body: z.object({
        plaintext: DataBase64Schema.describe(KMS.ENCRYPT.plaintext)
      }),
      response: {
        200: z.object({
          ciphertext: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        body: { plaintext },
        actor
      } = req;

      const { ciphertext, projectId } = await cmekCryptoService.encrypt({
        keyId,
        plaintext,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_ENCRYPT,
          metadata: {
            keyId
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.CmekEncrypt,
        organizationId: actor.orgId,
        properties: { keyId, projectId }
      });

      return { ciphertext };
    }
  });

  server.route({
    method: "GET",
    url: "/keys/:keyId/signing-algorithms",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listKmsKeySigningAlgorithms",
      tags: [ApiDocsTags.KmsSigning],
      description: "List all available signing algorithms for a KMS key",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.LIST_SIGNING_ALGORITHMS.keyId)
      }),
      response: {
        200: z.object({
          signingAlgorithms: z.array(z.nativeEnum(SigningAlgorithm))
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        actor
      } = req;

      const { signingAlgorithms, projectId } = await cmekCryptoService.listSigningAlgorithms({ keyId, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_LIST_SIGNING_ALGORITHMS,
          metadata: {
            keyId
          }
        }
      });

      return { signingAlgorithms };
    }
  });

  server.route({
    method: "POST",
    bodyLimit: KMS_PAYLOAD_BODY_LIMIT_BYTES,
    url: "/keys/:keyId/sign",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "signWithKmsKey",
      tags: [ApiDocsTags.KmsSigning],
      description: "Sign data with a KMS key.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.SIGN.keyId)
      }),
      body: z.object({
        signingAlgorithm: z.nativeEnum(SigningAlgorithm),
        isDigest: z.boolean().optional().default(false).describe(KMS.SIGN.isDigest),
        data: DataBase64Schema.describe(KMS.SIGN.data)
      }),
      response: {
        200: z.object({
          signature: z.string(),
          keyId: z.string().uuid(),
          signingAlgorithm: z.nativeEnum(SigningAlgorithm)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId: inputKeyId },
        body: { data, signingAlgorithm, isDigest },
        actor
      } = req;

      const { projectId, ...result } = await cmekCryptoService.sign({
        keyId: inputKeyId,
        data,
        signingAlgorithm,
        isDigest,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_SIGN,
          metadata: {
            keyId: inputKeyId,
            signingAlgorithm,
            signature: result.signature
          }
        }
      });
      return result;
    }
  });

  server.route({
    method: "POST",
    bodyLimit: KMS_PAYLOAD_BODY_LIMIT_BYTES,
    url: "/keys/:keyId/verify",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "verifyWithKmsKey",
      tags: [ApiDocsTags.KmsSigning],
      description: "Verify data signatures with a KMS key.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.VERIFY.keyId)
      }),
      body: z.object({
        isDigest: z.boolean().optional().default(false).describe(KMS.VERIFY.isDigest),
        data: DataBase64Schema.describe(KMS.VERIFY.data),
        signature: SignatureBase64Schema.describe(KMS.VERIFY.signature),
        signingAlgorithm: z.nativeEnum(SigningAlgorithm)
      }),
      response: {
        200: z.object({
          signatureValid: z.boolean(),
          keyId: z.string().uuid(),
          signingAlgorithm: z.nativeEnum(SigningAlgorithm)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        body: { data, signature, signingAlgorithm, isDigest },
        actor
      } = req;

      const { projectId, ...result } = await cmekCryptoService.verify({
        keyId,
        data,
        signature,
        signingAlgorithm,
        isDigest,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_VERIFY,
          metadata: {
            keyId,
            signatureValid: result.signatureValid,
            signingAlgorithm,
            signature
          }
        }
      });

      return result;
    }
  });

  server.route({
    method: "POST",
    bodyLimit: KMS_PAYLOAD_BODY_LIMIT_BYTES,
    url: "/keys/:keyId/generate-mac",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "generateMacWithKmsKey",
      tags: [ApiDocsTags.KmsSigning],
      description: "Generate an HMAC (MAC) for data with a KMS key.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.GENERATE_MAC.keyId)
      }),
      body: z.object({
        data: DataBase64Schema.describe(KMS.GENERATE_MAC.data)
      }),
      response: {
        200: z.object({
          mac: z.string(),
          keyId: z.string().uuid(),
          macAlgorithm: z.nativeEnum(HmacAlgorithm)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        body: { data },
        actor
      } = req;

      const { projectId, ...result } = await cmekCryptoService.generateMac({
        keyId,
        data,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_GENERATE_MAC,
          metadata: {
            keyId,
            macAlgorithm: result.macAlgorithm,
            mac: result.mac
          }
        }
      });

      return result;
    }
  });

  server.route({
    method: "POST",
    bodyLimit: KMS_PAYLOAD_BODY_LIMIT_BYTES,
    url: "/keys/:keyId/verify-mac",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "verifyMacWithKmsKey",
      tags: [ApiDocsTags.KmsSigning],
      description: "Verify an HMAC (MAC) for data with a KMS key.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.VERIFY_MAC.keyId)
      }),
      body: z.object({
        data: DataBase64Schema.describe(KMS.VERIFY_MAC.data),
        mac: MacBase64Schema.describe(KMS.VERIFY_MAC.mac)
      }),
      response: {
        200: z.object({
          macValid: z.boolean(),
          keyId: z.string().uuid(),
          macAlgorithm: z.nativeEnum(HmacAlgorithm)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        body: { data, mac },
        actor
      } = req;

      const { projectId, ...result } = await cmekCryptoService.verifyMac({
        keyId,
        data,
        mac,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_VERIFY_MAC,
          metadata: {
            keyId,
            macAlgorithm: result.macAlgorithm,
            mac,
            macValid: result.macValid
          }
        }
      });

      return result;
    }
  });

  server.route({
    method: "POST",
    url: "/keys/:keyId/encapsulate",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "encapsulateWithKmsKey",
      tags: [ApiDocsTags.KmsKem],
      description:
        "Encapsulate a fresh 32-byte shared secret with an enabled encapsulate-decapsulate ML-KEM key. Requires the Encapsulate permission.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.ENCAPSULATE.keyId)
      }),
      response: {
        200: z.object({
          ciphertext: z.string().describe(KMS.ENCAPSULATE.ciphertext),
          sharedSecret: z.string().describe(KMS.ENCAPSULATE.sharedSecret),
          keyId: z.string().uuid().describe(KMS.ENCAPSULATE.keyId),
          kemAlgorithm: z.nativeEnum(KemAlgorithm).describe(KMS.ENCAPSULATE.kemAlgorithm)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        actor
      } = req;

      const { projectId, keyName, ...result } = await cmekCryptoService.encapsulate({ keyId, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_ENCAPSULATE,
          metadata: {
            keyId,
            keyName,
            kemAlgorithm: result.kemAlgorithm
          }
        }
      });

      return result;
    }
  });

  server.route({
    method: "POST",
    url: "/keys/:keyId/decapsulate",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "decapsulateWithKmsKey",
      tags: [ApiDocsTags.KmsKem],
      description:
        "Decapsulate an ML-KEM ciphertext with an enabled encapsulate-decapsulate key. Requires the Decapsulate permission. Once a valid-length ciphertext reaches ML-KEM, NIST FIPS 203 implicit rejection returns a pseudorandom 32-byte secret if the ciphertext was modified or came from a different key pair; ciphertexts with invalid encoding or length return a 400 or 422 validation error (oversized request bodies return 413).",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.DECAPSULATE.keyId)
      }),
      body: z.object({
        ciphertext: KemCiphertextBase64Schema.describe(KMS.DECAPSULATE.ciphertext)
      }),
      response: {
        200: z.object({
          sharedSecret: z.string().describe(KMS.DECAPSULATE.sharedSecret),
          keyId: z.string().uuid().describe(KMS.DECAPSULATE.keyId),
          kemAlgorithm: z.nativeEnum(KemAlgorithm).describe(KMS.DECAPSULATE.kemAlgorithm)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        body: { ciphertext },
        actor
      } = req;

      const { projectId, keyName, ...result } = await cmekCryptoService.decapsulate({ keyId, ciphertext, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_DECAPSULATE,
          metadata: {
            keyId,
            keyName,
            kemAlgorithm: result.kemAlgorithm
          }
        }
      });

      return result;
    }
  });

  server.route({
    method: "POST",
    url: "/keys/:keyId/wrap-key",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "wrapKeyWithKmsKey",
      tags: [ApiDocsTags.KmsKem],
      description:
        "Wrap a data key (1 byte to 64 KB) with an enabled encapsulate-decapsulate ML-KEM key using hybrid ML-KEM, HKDF-SHA256, and AES-256-GCM. Requires the Encapsulate permission.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.WRAP_KEY.keyId)
      }),
      body: z.object({
        plaintext: KemWrapPlaintextBase64Schema.describe(KMS.WRAP_KEY.plaintext)
      }),
      response: {
        200: z.object({
          wrappedKey: z.string().describe(KMS.WRAP_KEY.wrappedKey),
          keyId: z.string().uuid().describe(KMS.WRAP_KEY.keyId),
          kemAlgorithm: z.nativeEnum(KemAlgorithm).describe(KMS.WRAP_KEY.kemAlgorithm)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        body: { plaintext },
        actor
      } = req;

      const { projectId, keyName, ...result } = await cmekCryptoService.wrapKey({ keyId, plaintext, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_WRAP_KEY,
          metadata: {
            keyId,
            keyName,
            kemAlgorithm: result.kemAlgorithm
          }
        }
      });

      return result;
    }
  });

  server.route({
    method: "POST",
    url: "/keys/:keyId/unwrap-key",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "unwrapKeyWithKmsKey",
      tags: [ApiDocsTags.KmsKem],
      description:
        "Unwrap a hybrid-wrapped data key (up to 64 KB plaintext) with an enabled encapsulate-decapsulate ML-KEM key. Requires the Decapsulate permission. Verifies envelope version, algorithm binding, and AES-256-GCM authentication tag before returning the plaintext.",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.UNWRAP_KEY.keyId)
      }),
      body: z.object({
        wrappedKey: KemWrappedKeyBase64Schema.describe(KMS.UNWRAP_KEY.wrappedKey)
      }),
      response: {
        200: z.object({
          plaintext: z.string().describe(KMS.UNWRAP_KEY.plaintext),
          keyId: z.string().uuid().describe(KMS.UNWRAP_KEY.keyId),
          kemAlgorithm: z.nativeEnum(KemAlgorithm).describe(KMS.UNWRAP_KEY.kemAlgorithm)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        body: { wrappedKey },
        actor
      } = req;

      const { projectId, keyName, ...result } = await cmekCryptoService.unwrapKey({ keyId, wrappedKey, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_UNWRAP_KEY,
          metadata: {
            keyId,
            keyName,
            kemAlgorithm: result.kemAlgorithm
          }
        }
      });

      return result;
    }
  });

  server.route({
    method: "POST",
    bodyLimit: KMS_PAYLOAD_BODY_LIMIT_BYTES,
    url: "/keys/:keyId/decrypt",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "decryptWithKmsKey",
      tags: [ApiDocsTags.KmsEncryption],
      description: "Decrypt data with KMS key",
      params: z.object({
        keyId: z.string().uuid().describe(KMS.DECRYPT.keyId)
      }),
      body: z.object({
        ciphertext: CiphertextBase64Schema.describe(KMS.DECRYPT.ciphertext)
      }),
      response: {
        200: z.object({
          plaintext: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { keyId },
        body: { ciphertext },
        actor
      } = req;

      const { plaintext, projectId } = await cmekCryptoService.decrypt({
        keyId,
        ciphertext,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.CMEK_DECRYPT,
          metadata: {
            keyId
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.CmekDecrypt,
        organizationId: actor.orgId,
        properties: { keyId, projectId }
      });

      return { plaintext };
    }
  });
};
