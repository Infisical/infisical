import { decodeBase64ByteLength, isAsymmetricKmsKey, KEM_CIPHERTEXT_BYTES } from "@app/helpers/kms";
import {
  AsymmetricKeyAlgorithm,
  type HmacAlgorithm as THmacAlgorithm,
  HmacAlgorithm,
  type KemAlgorithm as TKemAlgorithm,
  KemAlgorithm,
  KmsKeyUsage,
  SymmetricKeyAlgorithm,
  type TCmek
} from "@app/hooks/api/cmeks/types";
import { OrderByDirection } from "@app/hooks/api/generic/types";

import { V4_DEMO_ORG_ID } from "../../mode";
import { createFixtureStore, fixtureMutation } from "../fixture-store";
import type { KmsAdapter } from "./contract";

const projectId = "kms-keys";
const jwksUrlOf = (id: string) => `https://app.infisical.com/api/v1/kms/keys/${id}/jwks.json`;
const key = (
  id: string,
  name: string,
  description: string,
  keyUsage: KmsKeyUsage,
  algorithm: TCmek["algorithm"],
  createdAt: string,
  extra: Partial<TCmek> = {}
): TCmek => ({
  id,
  name,
  description,
  keyUsage,
  algorithm,
  projectId,
  orgId: V4_DEMO_ORG_ID,
  isDisabled: false,
  isReserved: false,
  isExportable: true,
  hasDeleteProtection: false,
  version: 1,
  isPublicKeyPublished: false,
  kid:
    keyUsage === KmsKeyUsage.SIGN_VERIFY && !String(algorithm).startsWith("ML_DSA")
      ? `${id}:v1`
      : null,
  jwksUrl: null,
  createdAt,
  updatedAt: createdAt,
  ...extra
});

const store = createFixtureStore<TCmek[]>([
  key(
    "3f6c1a2e-8b4d-4e0f-9a7c-51d2e8b06f14",
    "backup-signing",
    "Nightly database backup archives",
    KmsKeyUsage.ENCRYPT_DECRYPT,
    SymmetricKeyAlgorithm.AES_GCM_256,
    "2026-04-07T09:12:00Z"
  ),
  key(
    "9b2e47d0-1c5a-4f8e-b3d6-0a7e9c4f2b81",
    "billing-pii",
    "Cardholder data in the billing service",
    KmsKeyUsage.ENCRYPT_DECRYPT,
    SymmetricKeyAlgorithm.AES_GCM_256,
    "2025-11-03T16:40:00Z",
    { version: 4, isExportable: false, hasDeleteProtection: true }
  ),
  key(
    "c41d8e06-7a3b-4b92-8f5e-2d6a0b9c7e33",
    "customer-exports",
    "Customer data export downloads",
    KmsKeyUsage.ENCRYPT_DECRYPT,
    SymmetricKeyAlgorithm.AES_GCM_256,
    "2026-02-18T11:05:00Z",
    { version: 2 }
  ),
  key(
    "5a0f93b7-2e6d-4c18-a4b0-8d3f1e7c6a59",
    "legacy-exports",
    "Replaced by customer-exports",
    KmsKeyUsage.ENCRYPT_DECRYPT,
    SymmetricKeyAlgorithm.AES_GCM_128,
    "2024-12-02T08:30:00Z",
    { version: 3, isDisabled: true }
  ),
  key(
    "e7b3290c-4f1a-4d6e-9c85-3b0a7d2e1f46",
    "release-signing",
    "Signs CLI and agent release artifacts",
    KmsKeyUsage.SIGN_VERIFY,
    AsymmetricKeyAlgorithm.RSA_4096,
    "2026-03-10T14:22:00Z",
    { isExportable: false, hasDeleteProtection: true }
  ),
  key(
    "1d8a6f25-9e0b-4a73-b2c4-6f5e8d1a0c97",
    "session-tokens",
    "Signs short-lived session tokens",
    KmsKeyUsage.SIGN_VERIFY,
    AsymmetricKeyAlgorithm.ECC_NIST_P256,
    "2026-08-30T10:00:00Z",
    {
      isPublicKeyPublished: true,
      jwksUrl: jwksUrlOf("1d8a6f25-9e0b-4a73-b2c4-6f5e8d1a0c97")
    }
  ),
  key(
    "f3a9d2c4-7e15-4b80-9c6a-2d8e1b5f0a73",
    "partner-federation-oidc-id-token-signing-key-eu-central-1-production",
    "Signs OIDC ID tokens that partner identity providers verify through the published JWKS endpoint",
    KmsKeyUsage.SIGN_VERIFY,
    AsymmetricKeyAlgorithm.RSA_4096,
    "2026-09-14T08:20:00Z",
    {
      isExportable: false,
      isPublicKeyPublished: true,
      jwksUrl: jwksUrlOf("f3a9d2c4-7e15-4b80-9c6a-2d8e1b5f0a73")
    }
  ),
  key(
    "82c5e0f9-3b7d-4e1a-8a6c-0f4b9d2e7a18",
    "webhook-hmac",
    "Authenticates outbound webhook payloads",
    KmsKeyUsage.GENERATE_VERIFY_MAC,
    HmacAlgorithm.HMAC_SHA_256,
    "2026-05-21T13:45:00Z"
  ),
  key(
    "a4e7c912-6d3b-4f80-9a1e-5c2b8d7e4f31",
    "data-key-kem",
    "Wraps data encryption keys with ML-KEM-768",
    KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
    KemAlgorithm.ML_KEM_768,
    "2026-10-15T12:00:00Z"
  )
]);

const material = (seed: string, bytes: number) => {
  let hash = 7;
  const out = new Uint8Array(bytes);
  for (let index = 0; index < bytes; index += 1) {
    for (const char of `${seed}:${index}`) {
      hash = (hash * 31 + char.charCodeAt(0)) % 2147483647;
    }
    out[index] = hash % 256;
  }
  return Buffer.from(out).toString("base64");
};

const encode = (data: string, isBase64Encoded?: boolean) =>
  isBase64Encoded ? data : Buffer.from(data).toString("base64");

const findKey = (keyId: string) => {
  const found = store.get().find((entry) => entry.id === keyId);
  if (!found) throw new Error("Key not found");
  return found;
};

const isAsymmetric = (entry: TCmek) => isAsymmetricKmsKey(entry.algorithm);

const privateKeyOf = (entry: TCmek) => {
  if (entry.algorithm === SymmetricKeyAlgorithm.AES_GCM_128) return material(entry.id, 16);
  if (
    entry.keyUsage === KmsKeyUsage.SIGN_VERIFY ||
    entry.keyUsage === KmsKeyUsage.ENCAPSULATE_DECAPSULATE
  )
    return material(`${entry.id}:private`, 120);
  return material(entry.id, 32);
};
const publicKeyOf = (entry: TCmek) => material(`${entry.id}:public`, 91);

const ciphertextPrefix = (keyId: string) => `demo:${keyId}:`;
const signatureOf = (keyId: string, algorithm: string, data: string) =>
  material(`${keyId}:${algorithm}:${data}`, 64);
const MAX_DEMO_KEM_ENTRIES = 20;
const demoKemCaps = new Map<string, string>();
const demoKemWraps = new Map<string, string>();

const setBoundedDemoEntry = (map: Map<string, string>, cacheKey: string, value: string) => {
  if (map.size >= MAX_DEMO_KEM_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(cacheKey, value);
};

const clearDemoKemForKey = (keyId: string) => {
  const prefix = `${keyId}:`;
  for (const cacheKey of demoKemCaps.keys()) {
    if (cacheKey.startsWith(prefix)) demoKemCaps.delete(cacheKey);
  }
  for (const cacheKey of demoKemWraps.keys()) {
    if (cacheKey.startsWith(prefix)) demoKemWraps.delete(cacheKey);
  }
};

const macOf = (keyId: string, data: string) => material(`${keyId}:mac:${data}`, 32);

const change = (keyId: string, patch: (current: TCmek) => Partial<TCmek>) =>
  store.update((keys) =>
    keys.map((entry) => (entry.id === keyId ? { ...entry, ...patch(entry) } : entry))
  );

export const kmsDemo: KmsAdapter = {
  useKeys: ({ offset = 0, limit = 100, orderDirection = OrderByDirection.ASC, search = "" }) => {
    const needle = search.trim().toLowerCase();
    const matched = store
      .use()
      .filter((entry) => !needle || entry.name.includes(needle) || entry.id.includes(needle))
      .sort(
        (a, b) => a.name.localeCompare(b.name) * (orderDirection === OrderByDirection.ASC ? 1 : -1)
      );
    return {
      data: { keys: matched.slice(offset, offset + limit), totalCount: matched.length },
      isPending: false,
      isFetching: false,
      error: null
    };
  },
  useCreateKey: fixtureMutation((input) => {
    const created = key(
      crypto.randomUUID(),
      input.name,
      input.description ?? "",
      input.keyUsage,
      input.algorithm,
      new Date().toISOString(),
      { isExportable: input.isExportable ?? true, hasDeleteProtection: input.hasDeleteProtection }
    );
    store.update((keys) => [...keys, created]);
    return created;
  }),
  useUpdateKey: fixtureMutation(({ keyId, projectId: _projectId, ...patch }) =>
    change(keyId, (current) => {
      const published = patch.isPublicKeyPublished ?? current.isPublicKeyPublished;
      return { ...patch, jwksUrl: published && current.kid ? jwksUrlOf(keyId) : null };
    })
  ),
  useRotateKey: fixtureMutation(({ keyId }) =>
    change(keyId, (current) => ({ version: current.version + 1 }))
  ),
  useDeleteKey: fixtureMutation(({ keyId }) => {
    clearDemoKemForKey(keyId);
    store.update((keys) => keys.filter((entry) => entry.id !== keyId));
  }),
  useEncrypt: fixtureMutation(({ keyId, plaintext, isBase64Encoded }) => {
    findKey(keyId);
    return {
      ciphertext: Buffer.from(
        `${ciphertextPrefix(keyId)}${encode(plaintext, isBase64Encoded)}`
      ).toString("base64")
    };
  }),
  useDecrypt: fixtureMutation(({ keyId, ciphertext }) => {
    findKey(keyId);
    const decoded = Buffer.from(ciphertext.trim(), "base64").toString("utf8");
    if (!decoded.startsWith(ciphertextPrefix(keyId)))
      throw new Error("The ciphertext was not encrypted with this key");
    return { plaintext: decoded.slice(ciphertextPrefix(keyId).length) };
  }),
  useSign: fixtureMutation(({ keyId, data, signingAlgorithm, isBase64Encoded }) => {
    findKey(keyId);
    return {
      keyId,
      signingAlgorithm,
      signature: signatureOf(keyId, signingAlgorithm, encode(data, isBase64Encoded))
    };
  }),
  useVerify: fixtureMutation(({ keyId, data, signature, signingAlgorithm, isBase64Encoded }) => {
    findKey(keyId);
    return {
      keyId,
      signingAlgorithm,
      signatureValid:
        signature.trim() === signatureOf(keyId, signingAlgorithm, encode(data, isBase64Encoded))
    };
  }),
  useGenerateMac: fixtureMutation(({ keyId, data, isBase64Encoded }) => ({
    keyId,
    macAlgorithm: findKey(keyId).algorithm as THmacAlgorithm,
    mac: macOf(keyId, encode(data, isBase64Encoded))
  })),
  useVerifyMac: fixtureMutation(({ keyId, data, mac, isBase64Encoded }) => ({
    keyId,
    macAlgorithm: findKey(keyId).algorithm as THmacAlgorithm,
    macValid: mac.trim() === macOf(keyId, encode(data, isBase64Encoded))
  })),
  useEncapsulate: fixtureMutation(({ keyId }) => {
    const entry = findKey(keyId);
    const alg = entry.algorithm as TKemAlgorithm;
    const seed = `${keyId}:${Date.now()}:${demoKemCaps.size}`;
    const ciphertext = material(`demo-kem-ct:${seed}`, KEM_CIPHERTEXT_BYTES[alg] ?? 1088);
    const sharedSecret = material(`demo-kem-ss:${seed}`, 32);
    setBoundedDemoEntry(demoKemCaps, `${keyId}:${ciphertext}`, sharedSecret);
    return {
      keyId,
      kemAlgorithm: alg,
      ciphertext,
      sharedSecret
    };
  }),
  useDecapsulate: fixtureMutation(({ keyId, ciphertext }) => {
    const entry = findKey(keyId);
    const alg = entry.algorithm as TKemAlgorithm;
    const trimmed = ciphertext.trim();
    const expectedBytes = KEM_CIPHERTEXT_BYTES[alg] ?? 1088;
    const actualBytes = decodeBase64ByteLength(trimmed);
    if (actualBytes !== expectedBytes) {
      throw new Error(
        `Invalid ciphertext length for ${alg}. Expected ${expectedBytes} bytes, got ${actualBytes ?? 0}.`
      );
    }
    const matched = demoKemCaps.get(`${keyId}:${trimmed}`);
    return {
      keyId,
      kemAlgorithm: alg,
      sharedSecret: matched ?? material(`demo-kem-reject:${keyId}:${trimmed}`, 32)
    };
  }),
  useWrapKey: fixtureMutation(({ keyId, plaintext, isBase64Encoded }) => {
    const entry = findKey(keyId);
    const alg = entry.algorithm as TKemAlgorithm;
    const encoded = encode(plaintext, isBase64Encoded);
    const ctBytes = KEM_CIPHERTEXT_BYTES[alg] ?? 1088;
    const wrappedKey = material(
      `demo-kem-wrap:${keyId}:${Date.now()}:${demoKemWraps.size}`,
      2 + ctBytes + 12 + 16 + Math.max(1, decodeBase64ByteLength(encoded) ?? 32)
    );
    setBoundedDemoEntry(demoKemWraps, `${keyId}:${wrappedKey}`, encoded);
    return {
      keyId,
      kemAlgorithm: alg,
      wrappedKey
    };
  }),
  useUnwrapKey: fixtureMutation(({ keyId, wrappedKey }) => {
    const entry = findKey(keyId);
    const matched = demoKemWraps.get(`${keyId}:${wrappedKey.trim()}`);
    if (!matched) {
      throw new Error(
        "The wrapped key could not be unwrapped with this key. Check that it was wrapped with this key and has not been modified."
      );
    }
    return {
      keyId,
      kemAlgorithm: entry.algorithm as TKemAlgorithm,
      plaintext: matched
    };
  }),
  usePublicKey: (keyId, { enabled }) => {
    const entry = store.use().find((candidate) => candidate.id === keyId);
    return {
      data: enabled && entry && isAsymmetric(entry) ? { publicKey: publicKeyOf(entry) } : undefined,
      isPending: false,
      error: null
    };
  },
  usePrivateKey: (keyId, { enabled }) => {
    const entry = store.use().find((candidate) => candidate.id === keyId);
    return {
      data: enabled && entry?.isExportable ? { privateKey: privateKeyOf(entry) } : undefined,
      isPending: false,
      error: null
    };
  },
  useBulkExport: fixtureMutation(({ keyIds }) => ({
    keys: keyIds.map((keyId) => {
      const entry = findKey(keyId);
      return {
        keyId,
        name: entry.name,
        keyUsage: entry.keyUsage,
        algorithm: entry.algorithm,
        privateKey: privateKeyOf(entry),
        publicKey: isAsymmetric(entry) ? publicKeyOf(entry) : undefined
      };
    })
  })),
  useBulkImport: fixtureMutation(({ keys: entries }) => {
    const imported: { id: string; name: string }[] = [];
    const errors: { name: string; message: string }[] = [];
    entries.forEach((entry) => {
      if (store.get().some((existing) => existing.name === entry.name)) {
        errors.push({ name: entry.name, message: "A key with this name already exists" });
        return;
      }
      const created = key(
        crypto.randomUUID(),
        entry.name,
        "",
        entry.keyUsage,
        entry.algorithm,
        new Date().toISOString(),
        {
          isExportable: entry.isExportable ?? true,
          hasDeleteProtection: entry.hasDeleteProtection ?? false
        }
      );
      store.update((current) => [...current, created]);
      imported.push({ id: created.id, name: created.name });
    });
    return { keys: imported, errors };
  })
};

export const kmsDemoKeyCount = () => store.get().length;
