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
  secretMetadata?: { key: string; value?: string | null; encryptedValue?: Buffer | null }[];
};

// What a secret adds to its folder's size: the same fields sumSharedSecretBytesInFolder adds up in SQL.
export const secretFolderBytes = ({ key, encryptedValue, encryptedComment, secretMetadata }: TSizedSecret) =>
  Buffer.byteLength(key, "utf8") +
  encryptedSecretFieldBytes(encryptedValue) +
  encryptedSecretFieldBytes(encryptedComment) +
  (secretMetadata ?? []).reduce(
    (total, meta) =>
      total +
      Buffer.byteLength(meta.key, "utf8") +
      Buffer.byteLength(meta.value ?? "", "utf8") +
      encryptedSecretFieldBytes(meta.encryptedValue),
    0
  );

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

// Values a provider generated (secret rotation) are never held below this, so lowering SECRET_VALUE_MAX_BYTES under
// the size of a real credential can't fail a rotation after the provider already changed it, while a provider that
// returns an absurd value is still refused.
export const PROVIDER_GENERATED_VALUE_MIN_LIMIT_BYTES = 65_536;

export const assertSecretValuesWithinSizeLimit = (
  secrets: { key?: string | null; encryptedValue?: Buffer | null }[],
  { providerGenerated = false }: { providerGenerated?: boolean } = {}
) => {
  const configured = getConfig().SECRET_VALUE_MAX_BYTES;
  const max = providerGenerated ? Math.max(configured, PROVIDER_GENERATED_VALUE_MIN_LIMIT_BYTES) : configured;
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

// A value brought back from history (rollback, revert) is held to the limit unless it replaces a live value at least
// as large: existing data keeps working, but an oversized value can't come back once it was deleted or replaced.
export const assertRestoredValueWithinSizeLimit = ({
  key,
  restored,
  current
}: {
  key: string;
  restored?: Buffer | null;
  current?: Buffer | null;
}) => {
  const max = getConfig().SECRET_VALUE_MAX_BYTES;
  const bytes = encryptedSecretFieldBytes(restored);
  if (bytes <= max || bytes <= encryptedSecretFieldBytes(current)) return;
  throw new BadRequestError({
    name: "ResourceLimitExceeded",
    message: `Restoring secret '${key}' would bring back a value of ${formatByteSize(bytes)}, over the ${formatByteSize(max)} limit for one secret value. Restore a version whose value fits, or leave this secret out of the restore.`
  });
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

export type TRewrittenSecret = {
  folderId: string;
  key: string;
  type: string;
  bytesBefore: number;
  bytesAfter: number;
};

// Records one rewritten value, keeping the size from before the first rewrite when the same secret is rewritten twice.
export const recordRewrittenSecret = (
  rewrites: Map<string, TRewrittenSecret>,
  id: string,
  rewrite: TRewrittenSecret
) => {
  const previous = rewrites.get(id);
  rewrites.set(id, previous ? { ...rewrite, bytesBefore: previous.bytesBefore } : rewrite);
};

// For values rewritten as a consequence of another change (references updated after a rename or a move). Runs after
// the rewrites, inside their transaction, so a refusal rolls them back along with the change that caused them. The
// rewritten secrets can sit where the actor has no access, so the refusal names neither them nor their folders.
export const assertRewrittenSecretsWithinSizeLimits = async ({
  rewrites,
  sumSharedSecretBytesInFolder,
  deferredFolderId
}: {
  rewrites: Iterable<TRewrittenSecret>;
  // The folder whose size the caller checks itself once its other writes ran (startDeferredFolderSizeCheck).
  deferredFolderId?: string;
  sumSharedSecretBytesInFolder: (folderId: string) => Promise<number>;
}) => {
  const { SECRET_VALUE_MAX_BYTES: valueMax, SECRET_FOLDER_MAX_BYTES: folderMax } = getConfig();
  const growthByFolder = new Map<string, number>();
  for (const rewrite of rewrites) {
    if (rewrite.bytesAfter > valueMax && rewrite.bytesAfter > rewrite.bytesBefore) {
      throw new BadRequestError({
        name: "ResourceLimitExceeded",
        message: `This change rewrites the references to this secret in other secrets, which would bring one of their values over the ${formatByteSize(valueMax)} limit for one secret value. Use a shorter name or path, or reference this secret from fewer places.`
      });
    }
    if (rewrite.folderId !== deferredFolderId && isSharedSecretType(rewrite.type)) {
      growthByFolder.set(
        rewrite.folderId,
        (growthByFolder.get(rewrite.folderId) ?? 0) + rewrite.bytesAfter - rewrite.bytesBefore
      );
    }
  }
  for (const [folderId, growth] of growthByFolder) {
    if (growth > 0) {
      // eslint-disable-next-line no-await-in-loop
      const after = await sumSharedSecretBytesInFolder(folderId);
      if (after > folderMax) {
        throw new BadRequestError({
          name: "ResourceLimitExceeded",
          message: `This change rewrites the references to this secret in other secrets, which would bring a folder over the ${formatByteSize(folderMax)} limit for one folder. Use a shorter name or path, or reference this secret from fewer places.`
        });
      }
    }
  }
};

// For an operation that applies several writes to one folder in one transaction, such as a merged change request that
// creates a secret before deleting the one it replaces: the folder is held to the cap by the final result, not by
// each step, so a replacement that ends smaller is not refused halfway through.
export const startDeferredFolderSizeCheck = async (
  sumFolderBytes: () => Promise<number>,
  scope: Pick<TSecretEventScope, "environment" | "secretPath">
) => {
  const before = await sumFolderBytes();
  return async () => {
    const after = await sumFolderBytes();
    assertFolderSizeWithinLimit({ used: before, adding: after - before, scope });
  };
};
