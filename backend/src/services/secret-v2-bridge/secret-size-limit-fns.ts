import { SecretType } from "@app/db/schemas";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";

import { TSecretEventScope } from "./secret-events";

// Secret values and comments are encrypted with the project's data key, whose blobs are frozen as
// iv(12) || ciphertext || tag(16) || "v01" (see src/domains/platform/kms-core/AGENTS.md, "Formats"). AES-GCM is
// unpadded, so the plaintext is exactly the blob minus these bytes, and sizes can be checked without decrypting.
export const SECRET_CIPHERTEXT_OVERHEAD_BYTES = 31;

export const encryptedSecretFieldBytes = (blob?: Buffer | null) =>
  blob ? Math.max(blob.length - SECRET_CIPHERTEXT_OVERHEAD_BYTES, 0) : 0;

type TSizedSecret = {
  key: string;
  encryptedValue?: Buffer | null;
  encryptedComment?: Buffer | null;
};

// What a secret adds to its folder's size: the same fields sumSharedSecretBytesInFolder adds up in SQL.
export const secretFolderBytes = ({ key, encryptedValue, encryptedComment }: TSizedSecret) =>
  Buffer.byteLength(key, "utf8") +
  encryptedSecretFieldBytes(encryptedValue) +
  encryptedSecretFieldBytes(encryptedComment);

// The read payload also carries the ids of referenced secrets (appended last by withReferencedSecretIds in getSecrets)
// for reference reporting, and the response leaves them out, so their bytes are taken off.
export const secretReadPayloadBytes = (serialized: Buffer, referencedIds: string[]) =>
  serialized.byteLength -
  (referencedIds.length ? Buffer.byteLength(`,"referencedSecretIds":${JSON.stringify(referencedIds)}`) : 0);

export const isSharedSecretType = (type?: string | null) => !type || type === SecretType.Shared;

export const formatByteSize = (bytes: number) => {
  const units = ["bytes", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${bytes} bytes`;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ${units[unit]}`;
};

export const assertSecretValuesWithinSizeLimit = (
  secrets: { key?: string | null; encryptedValue?: Buffer | null }[]
) => {
  const max = getConfig().SECRET_VALUE_MAX_BYTES;
  for (const { key, encryptedValue } of secrets) {
    const bytes = encryptedSecretFieldBytes(encryptedValue);
    if (bytes > max) {
      throw new BadRequestError({
        name: "ResourceLimitExceeded",
        message: `The value of secret '${key ?? ""}' is ${formatByteSize(bytes)}, over the ${formatByteSize(max)} limit for one secret value. Store large files or data outside Infisical and keep only a reference to them in the secret.`
      });
    }
  }
};

// Refuses only a write that grows the folder past the cap, so a folder already over it can still shrink.
export const assertFolderSizeWithinLimit = ({
  used,
  adding,
  scope
}: {
  used: number;
  adding: number;
  scope: Pick<TSecretEventScope, "environment" | "secretPath">;
}) => {
  if (adding <= 0) return;
  const max = getConfig().SECRET_FOLDER_MAX_BYTES;
  if (used + adding <= max) return;
  throw new BadRequestError({
    name: "ResourceLimitExceeded",
    message: `This change would bring the secrets in folder '${scope.secretPath}' of environment '${scope.environment}' to ${formatByteSize(used + adding)}, over the ${formatByteSize(max)} limit for one folder. Move some secrets to another folder or delete ones you no longer need.`
  });
};
