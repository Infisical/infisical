import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";

import { TCipherPairSource } from "../dependencies";

/** Everything a connection stores encrypted uses the data key of the project it lives in, or of its org. */
export type TCipherScope = { orgId: string; projectId?: string | null };

const dataKeyOf = ({ orgId, projectId }: TCipherScope) =>
  projectId
    ? ({ type: KmsDataKey.SecretManager, projectId } as const)
    : ({ type: KmsDataKey.Organization, orgId } as const);

/** Creates the scope's data key if it doesn't exist yet, which takes advisory locks. */
export const prepareDataKey = async (kmsDataKeyService: TCipherPairSource, scope: TCipherScope) => {
  await kmsDataKeyService.createCipherPairWithDataKey(dataKeyOf(scope));
};

export const encryptText = async (kmsDataKeyService: TCipherPairSource, scope: TCipherScope, text: string) => {
  const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey(dataKeyOf(scope));
  return encryptor({ plainText: Buffer.from(text) }).cipherTextBlob;
};

// The plural forms resolve the scope's data key once for all the values.
export const encryptTexts = async <T extends string[]>(
  kmsDataKeyService: TCipherPairSource,
  scope: TCipherScope,
  texts: [...T]
) => {
  const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey(dataKeyOf(scope));
  return texts.map((text) => encryptor({ plainText: Buffer.from(text) }).cipherTextBlob) as { [K in keyof T]: Buffer };
};

export const decryptTexts = async <T extends Buffer[]>(
  kmsDataKeyService: TCipherPairSource,
  scope: TCipherScope,
  encrypted: [...T]
) => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(dataKeyOf(scope));
  return encrypted.map((cipherTextBlob) => decryptor({ cipherTextBlob }).toString()) as { [K in keyof T]: string };
};

export const decryptText = async (kmsDataKeyService: TCipherPairSource, scope: TCipherScope, encrypted: Buffer) => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(dataKeyOf(scope));
  return decryptor({ cipherTextBlob: encrypted }).toString();
};

export const encryptJson = (kmsDataKeyService: TCipherPairSource, scope: TCipherScope, value: unknown) =>
  encryptText(kmsDataKeyService, scope, JSON.stringify(value));

export const decryptJson = async <T>(kmsDataKeyService: TCipherPairSource, scope: TCipherScope, encrypted: Buffer) =>
  JSON.parse(await decryptText(kmsDataKeyService, scope, encrypted)) as T;

/** Identifies stored credentials without revealing them. */
export const hashEncryptedCredentials = (encryptedCredentials: Buffer) =>
  crypto.nativeCrypto.createHash("sha256").update(encryptedCredentials).digest("hex");
