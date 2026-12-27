import { z } from "zod";

import { InternalKmsSchema, KmsKeysSchema } from "@app/db/schemas";
import { KmsKeyUsage } from "@app/domains/platform/kms-core/ce/module";
import { KMS } from "@app/lib/api-docs";
import { getBase64SizeInBytes, isBase64 } from "@app/lib/base64";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { HmacAlgorithm } from "@app/lib/crypto/hmac";
import {
  KemAlgorithm,
  MAX_KEM_CIPHERTEXT_BYTES,
  MAX_KEM_WRAP_PLAINTEXT_BYTES,
  MAX_KEM_WRAPPED_KEY_BYTES
} from "@app/lib/crypto/kem";
import { AsymmetricKeyAlgorithm } from "@app/lib/crypto/sign";
import { openApiHidden, slugSchema } from "@app/server/lib/schemas";

import { Cmek } from "../models/cmek";

export const KeyNameSchema = slugSchema({ min: 1, max: 32, field: "Name" });
export const KeyDescriptionSchema = z.string().trim().max(255).optional();

export const KeyAlgorithmSchema = z.enum([
  ...Object.values(SymmetricKeyAlgorithm),
  ...Object.values(AsymmetricKeyAlgorithm),
  ...Object.values(HmacAlgorithm),
  ...Object.values(KemAlgorithm)
] as [string, ...string[]]);

// Deprecated alias for `algorithm`, retained for backwards compatibility.
export const DeprecatedEncryptionAlgorithmSchema = KeyAlgorithmSchema.optional().describe(openApiHidden());

export const ALGORITHMS_BY_KEY_USAGE: Record<KmsKeyUsage, { algorithms: string[]; label: string; kind: string }> = {
  [KmsKeyUsage.ENCRYPT_DECRYPT]: {
    algorithms: Object.values(SymmetricKeyAlgorithm),
    label: "symmetric encryption algorithm",
    kind: "a symmetric algorithm"
  },
  [KmsKeyUsage.SIGN_VERIFY]: {
    algorithms: Object.values(AsymmetricKeyAlgorithm),
    label: "asymmetric sign-verify algorithm",
    kind: "an asymmetric algorithm"
  },
  [KmsKeyUsage.GENERATE_VERIFY_MAC]: {
    algorithms: Object.values(HmacAlgorithm),
    label: "HMAC algorithm",
    kind: "an HMAC algorithm"
  },
  [KmsKeyUsage.ENCAPSULATE_DECAPSULATE]: {
    algorithms: Object.values(KemAlgorithm),
    label: "KEM algorithm",
    kind: "a KEM algorithm"
  }
};

export const CmekSchema = KmsKeysSchema.merge(InternalKmsSchema.pick({ version: true, encryptionAlgorithm: true }))
  .omit({
    isReserved: true
  })
  .extend({
    algorithm: z.string(),
    encryptionAlgorithm: z.string().describe(openApiHidden()),
    kid: z.string().nullable().describe(KMS.PUBLIC_JWKS.kid),
    jwksUrl: z.string().nullable().describe(KMS.PUBLIC_JWKS.jwksUrl)
  });

export const toCmekResponse = (cmek: Cmek, siteUrl: string | undefined) => {
  const key = cmek.toJSON();
  return {
    ...key,
    encryptionAlgorithm: cmek.encryptionAlgorithm,
    algorithm: cmek.encryptionAlgorithm,
    version: cmek.version,
    kid: cmek.kid,
    jwksUrl: key.isPublicKeyPublished && siteUrl ? `${siteUrl}/api/v1/kms/keys/${key.id}/jwks.json` : null
  };
};

const MAX_KMS_PAYLOAD_BYTES = 1024 * 1024;
// AES-GCM ciphertext carries a 12-byte IV, 16-byte auth tag, and 3-byte version blob on top of the plaintext,
// so the decrypt limit must exceed the encrypt limit or a max-size encrypt's output can't be decrypted.
const MAX_KMS_CIPHERTEXT_BYTES = MAX_KMS_PAYLOAD_BYTES + 1024;
const MAX_KMS_SIGNATURE_BYTES = 8192;
const MAX_KMS_MAC_BYTES = 1024;

const createBase64Schema = (field: string, maxBytes: number) =>
  z.string().superRefine((val, ctx) => {
    if (!isBase64(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${field} must be base64 encoded`
      });
    }

    if (getBase64SizeInBytes(val) > maxBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${field} cannot exceed ${maxBytes} bytes`
      });
    }
  });

export const DataBase64Schema = createBase64Schema("data", MAX_KMS_PAYLOAD_BYTES);
export const CiphertextBase64Schema = createBase64Schema("ciphertext", MAX_KMS_CIPHERTEXT_BYTES);
export const SignatureBase64Schema = createBase64Schema("signature", MAX_KMS_SIGNATURE_BYTES);
export const MacBase64Schema = createBase64Schema("mac", MAX_KMS_MAC_BYTES);
export const KemCiphertextBase64Schema = createBase64Schema("ciphertext", MAX_KEM_CIPHERTEXT_BYTES);
export const KemWrapPlaintextBase64Schema = createBase64Schema("plaintext", MAX_KEM_WRAP_PLAINTEXT_BYTES).refine(
  (val) => getBase64SizeInBytes(val) > 0,
  "plaintext cannot be empty"
);
export const KemWrappedKeyBase64Schema = createBase64Schema("wrappedKey", MAX_KEM_WRAPPED_KEY_BYTES);
