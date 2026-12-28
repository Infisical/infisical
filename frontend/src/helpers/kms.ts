import {
  AsymmetricKeyAlgorithm,
  HmacAlgorithm,
  KemAlgorithm,
  KmsKeyUsage,
  SigningAlgorithm,
  SymmetricKeyAlgorithm,
  TCmek
} from "@app/hooks/api/cmeks";

export const kmsKeyUsageOptions: Record<
  KmsKeyUsage,
  {
    label: string;
    tooltip: string;
  }
> = {
  [KmsKeyUsage.ENCRYPT_DECRYPT]: {
    label: "Encrypt/Decrypt",
    tooltip: "Use the key only to encrypt and decrypt data."
  },
  [KmsKeyUsage.SIGN_VERIFY]: {
    label: "Sign/Verify",
    tooltip:
      "Key pairs for digital signing. Uses the private key for signing and the public key for verification."
  },
  [KmsKeyUsage.GENERATE_VERIFY_MAC]: {
    label: "Generate/Verify MAC",
    tooltip:
      "Symmetric HMAC keys for generating and verifying hash-based message authentication codes (MACs)."
  },
  [KmsKeyUsage.ENCAPSULATE_DECAPSULATE]: {
    label: "Encapsulate/Decapsulate",
    tooltip:
      "Post-quantum ML-KEM key pairs for encapsulating shared secrets and wrapping data keys."
  }
};

export const keyUsageDefaultOption: Record<
  KmsKeyUsage,
  SymmetricKeyAlgorithm | AsymmetricKeyAlgorithm | HmacAlgorithm | KemAlgorithm
> = {
  [KmsKeyUsage.ENCRYPT_DECRYPT]: SymmetricKeyAlgorithm.AES_GCM_256,
  [KmsKeyUsage.SIGN_VERIFY]: AsymmetricKeyAlgorithm.RSA_4096,
  [KmsKeyUsage.GENERATE_VERIFY_MAC]: HmacAlgorithm.HMAC_SHA_256,
  [KmsKeyUsage.ENCAPSULATE_DECAPSULATE]: KemAlgorithm.ML_KEM_768
};

export const isAsymmetricKmsKey = (algorithm: string): boolean =>
  (Object.values(AsymmetricKeyAlgorithm) as string[]).includes(algorithm) ||
  (Object.values(KemAlgorithm) as string[]).includes(algorithm);

const PQC_ASYMMETRIC_ALGORITHMS = new Set<string>([
  AsymmetricKeyAlgorithm.ML_DSA_44,
  AsymmetricKeyAlgorithm.ML_DSA_65,
  AsymmetricKeyAlgorithm.ML_DSA_87,
  ...Object.values(KemAlgorithm)
]);

export const isPqcKmsAlgorithm = (algorithm: string): boolean =>
  PQC_ASYMMETRIC_ALGORITHMS.has(algorithm);

export const formatKmsKeyAlgorithm = (algorithm: string): string =>
  algorithm.replaceAll("_", "-").toUpperCase();

export const KEM_CIPHERTEXT_BYTES: Record<KemAlgorithm, number> = {
  [KemAlgorithm.ML_KEM_512]: 768,
  [KemAlgorithm.ML_KEM_768]: 1088,
  [KemAlgorithm.ML_KEM_1024]: 1568
};

export const MAX_KEM_WRAP_PLAINTEXT_BYTES = 64 * 1024;
const KEM_WRAP_FIXED_OVERHEAD_BYTES = 2 + 12 + 16;

const BASE64_CHAR_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export const decodeBase64ByteLength = (value: string, maxBytes?: number): number | null => {
  if (!value || value.length % 4 !== 0) return null;
  if (maxBytes !== undefined && value.length > Math.ceil(maxBytes / 3) * 4) return null;
  if (!BASE64_CHAR_PATTERN.test(value)) return null;
  let padding = 0;
  if (value.endsWith("==")) padding = 2;
  else if (value.endsWith("=")) padding = 1;
  return (value.length / 4) * 3 - padding;
};

export const validateKemCiphertext = (value: string, algorithm: string): string | undefined => {
  const trimmed = value.trim();
  if (!trimmed) return "Ciphertext cannot be empty";
  const expected = KEM_CIPHERTEXT_BYTES[algorithm as KemAlgorithm];
  const maxEncodedChars = expected ? Math.ceil(expected / 3) * 4 : Math.ceil(1568 / 3) * 4;
  if (trimmed.length > maxEncodedChars) {
    return expected
      ? `Ciphertext must be ${expected} bytes (${formatKmsKeyAlgorithm(algorithm)})`
      : "Ciphertext exceeds the maximum allowed size";
  }
  const byteLength = decodeBase64ByteLength(trimmed);
  if (byteLength === null) return "Ciphertext must be valid Base64";
  if (expected && byteLength !== expected) {
    return `Ciphertext must be ${expected} bytes (${formatKmsKeyAlgorithm(algorithm)}), got ${byteLength} bytes`;
  }
  return undefined;
};

export const validateKemWrapPlaintext = (
  value: string,
  isBase64Encoded: boolean
): string | undefined => {
  if (isBase64Encoded) {
    const trimmed = value.trim();
    if (!trimmed) return "Key material cannot be empty";
    if (trimmed.length > Math.ceil(MAX_KEM_WRAP_PLAINTEXT_BYTES / 3) * 4) {
      return `Key material must be between 1 and ${MAX_KEM_WRAP_PLAINTEXT_BYTES.toLocaleString()} bytes`;
    }
    const byteLength = decodeBase64ByteLength(trimmed);
    if (byteLength === null) return "Key material must be valid Base64";
    if (byteLength < 1 || byteLength > MAX_KEM_WRAP_PLAINTEXT_BYTES) {
      return `Key material must be between 1 and ${MAX_KEM_WRAP_PLAINTEXT_BYTES.toLocaleString()} bytes`;
    }
    return undefined;
  }
  if (!value) return "Key material cannot be empty";
  if (value.length > MAX_KEM_WRAP_PLAINTEXT_BYTES) {
    return `Key material cannot exceed ${MAX_KEM_WRAP_PLAINTEXT_BYTES.toLocaleString()} bytes`;
  }
  const byteLength = new TextEncoder().encode(value).length;
  if (byteLength > MAX_KEM_WRAP_PLAINTEXT_BYTES) {
    return `Key material cannot exceed ${MAX_KEM_WRAP_PLAINTEXT_BYTES.toLocaleString()} bytes`;
  }
  return undefined;
};

export const validateKemWrappedKey = (value: string, algorithm: string): string | undefined => {
  const trimmed = value.trim();
  if (!trimmed) return "Wrapped key cannot be empty";
  const ctBytes = KEM_CIPHERTEXT_BYTES[algorithm as KemAlgorithm];
  const maxBytes = (ctBytes ?? 1568) + KEM_WRAP_FIXED_OVERHEAD_BYTES + MAX_KEM_WRAP_PLAINTEXT_BYTES;
  if (trimmed.length > Math.ceil(maxBytes / 3) * 4) {
    return "Wrapped key length is invalid for this key algorithm";
  }
  const byteLength = decodeBase64ByteLength(trimmed);
  if (byteLength === null) return "Wrapped key must be valid Base64";
  if (ctBytes) {
    const overhead = KEM_WRAP_FIXED_OVERHEAD_BYTES + ctBytes;
    if (byteLength < overhead + 1 || byteLength > overhead + MAX_KEM_WRAP_PLAINTEXT_BYTES) {
      return "Wrapped key length is invalid for this key algorithm";
    }
  }
  return undefined;
};

export const getAllowedSigningAlgorithms = (cmek: TCmek): SigningAlgorithm[] =>
  Object.values(SigningAlgorithm).filter((a) => {
    if (cmek?.algorithm?.startsWith("ML_DSA") || cmek?.algorithm === AsymmetricKeyAlgorithm.ED25519)
      return (a as string) === (cmek.algorithm as string);
    if (cmek?.algorithm?.startsWith("RSA")) return a.toLowerCase().startsWith("rsa");
    return a.toLowerCase().startsWith("ecdsa");
  });

export const getDefaultSigningAlgorithm = (cmek: TCmek): SigningAlgorithm => {
  if (cmek?.algorithm?.startsWith("ML_DSA") || cmek?.algorithm === AsymmetricKeyAlgorithm.ED25519) {
    return cmek.algorithm as unknown as SigningAlgorithm;
  }
  if (cmek?.algorithm?.startsWith("RSA")) {
    return SigningAlgorithm.RSASSA_PKCS1_V1_5_SHA_256;
  }
  return SigningAlgorithm.ECDSA_SHA_256;
};
