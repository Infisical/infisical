import { v5 as uuidv5 } from "uuid";

import {
  SecretKeyEncoding,
  SecretType,
  TIntegrationAuths,
  TProjectBots,
  TSecrets,
  TSecretVersions
} from "@app/db/schemas";
import { TCipherPair } from "@app/domains/platform/kms-core/ce/module";
import { createSecretValueBlindIndexer } from "@app/lib/crypto/blind-index";
import { symmetricCipherService, SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { crypto, SymmetricKeySize } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { recordLegacyRootKeyUsageMetric } from "@app/lib/telemetry/metrics";

import { getBotPrivateKey } from "../project-bot/project-bot-fns";
import { TServerHeldMemberKey } from "./legacy-project-migration-dal";
import {
  LegacyProjectVerificationReason,
  LegacyProjectVerificationTable,
  TLegacyProjectVerificationProblem,
  TLegacyRowStamps
} from "./legacy-project-migration-types";

export type TLegacyCiphertext = { ciphertext: string; iv: string; tag: string };

// Fixed, so the check can find the version row an upgrade adds for a secret.
const CURRENT_VERSION_ID_NAMESPACE = "5e9620b4-9654-498d-b661-ce12b7b06599";

// The length of secrets_v2.key and secret_versions_v2.key.
const MAX_SECRET_KEY_LENGTH = 500;

// The most secrets, secret versions and folders one upgrade handles. Each folder adds a history commit and checkpoint
// rows inside the upgrade's transaction, so this bounds how long the upgrade holds the project's locks.
export const DEFAULT_MAX_PROJECT_ROWS = 50_000;

// The most encrypted secret data (names, values and comments, with their history) one upgrade loads. Every byte is
// held in memory about four times at once (legacy, decrypted, re-encrypted, and as returned by the insert), so this
// keeps one upgrade near 256 MB on the API pod that runs the server's job, however large the values are.
export const DEFAULT_MAX_PROJECT_BYTES = 64 * 1024 * 1024;

export const formatByteSize = (bytes: number) =>
  bytes < 1024 * 1024 ? `${bytes} bytes` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

export const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

// A key held only in memory that encrypts and indexes values the way a data key does. A dry run uses it for a project
// or org with no key yet, since making one writes it and, on an external KMS, calls the provider.
export const createThrowawayCipherPair = (): TCipherPair => {
  const key = crypto.randomBytes(32);
  const cipher = symmetricCipherService(SymmetricKeyAlgorithm.AES_GCM_256);
  return {
    encryptor: ({ plainText }) => ({ cipherTextBlob: cipher.encrypt(plainText, key) }),
    decryptor: ({ cipherTextBlob }) => cipher.decrypt(cipherTextBlob, key),
    generateSecretBlindIndex: createSecretValueBlindIndexer(key)
  };
};

export const decryptWithLegacyProjectKey = ({ ciphertext, iv, tag }: TLegacyCiphertext, projectKey: string) =>
  crypto.encryption().symmetric().decrypt({ ciphertext, iv, tag, key: projectKey, keySize: SymmetricKeySize.Bits128 });

const decryptOptional = (
  parts: { ciphertext?: string | null; iv?: string | null; tag?: string | null },
  projectKey: string
) =>
  parts.ciphertext && parts.iv && parts.tag
    ? decryptWithLegacyProjectKey({ ciphertext: parts.ciphertext, iv: parts.iv, tag: parts.tag }, projectKey)
    : undefined;

export const decryptLegacySecretFields = (
  row: Pick<
    TSecrets,
    | "secretKeyCiphertext"
    | "secretKeyIV"
    | "secretKeyTag"
    | "secretValueCiphertext"
    | "secretValueIV"
    | "secretValueTag"
    | "secretCommentCiphertext"
    | "secretCommentIV"
    | "secretCommentTag"
  >,
  projectKey: string
) => ({
  key: decryptWithLegacyProjectKey(
    { ciphertext: row.secretKeyCiphertext, iv: row.secretKeyIV, tag: row.secretKeyTag },
    projectKey
  ),
  value: decryptWithLegacyProjectKey(
    { ciphertext: row.secretValueCiphertext, iv: row.secretValueIV, tag: row.secretValueTag },
    projectKey
  ),
  comment:
    decryptOptional(
      { ciphertext: row.secretCommentCiphertext, iv: row.secretCommentIV, tag: row.secretCommentTag },
      projectKey
    ) ?? ""
});

export const unwrapLegacyProjectKey = ({
  encryptedProjectKey,
  nonce,
  senderPublicKey,
  receiverPrivateKey
}: {
  encryptedProjectKey: string;
  nonce: string;
  senderPublicKey: string;
  receiverPrivateKey: string;
}) =>
  crypto.encryption().asymmetric().decrypt({
    ciphertext: encryptedProjectKey,
    nonce,
    publicKey: senderPublicKey,
    privateKey: receiverPrivateKey
  });

// Returns nothing for a bot that never received the project key (most V1 bots were never turned on) or whose sender
// is gone. An inactive bot is still tried: turning a bot off clears its key, so one that kept a key is a leftover from
// before the move to Postgres, and the key is checked against a secret before it is used.
export const getProjectKeyFromBot = (bot: TProjectBots & { sender: { publicKey?: string | null } }) => {
  if (!bot.encryptedProjectKey || !bot.encryptedProjectKeyNonce || !bot.sender.publicKey) {
    return undefined;
  }
  return unwrapLegacyProjectKey({
    encryptedProjectKey: bot.encryptedProjectKey,
    nonce: bot.encryptedProjectKeyNonce,
    senderPublicKey: bot.sender.publicKey,
    receiverPrivateKey: getBotPrivateKey({ bot })
  });
};

export const getProjectKeyFromServerHeldMemberKey = (projectId: string, memberKey: TServerHeldMemberKey) => {
  recordLegacyRootKeyUsageMetric({ operation: "decrypt", surface: "user_private_key" });
  logger.info(
    `Legacy root key used to read a server-held user private key [projectId=${projectId}] [userId=${memberKey.userId}]`
  );
  const privateKey = crypto
    .encryption()
    .symmetric()
    .decryptWithRootEncryptionKey({
      ciphertext: memberKey.serverEncryptedPrivateKey,
      iv: memberKey.serverEncryptedPrivateKeyIV,
      tag: memberKey.serverEncryptedPrivateKeyTag,
      keyEncoding: memberKey.serverEncryptedPrivateKeyEncoding as SecretKeyEncoding
    });
  return unwrapLegacyProjectKey({
    encryptedProjectKey: memberKey.encryptedProjectKey,
    nonce: memberKey.projectKeyNonce,
    senderPublicKey: memberKey.senderPublicKey,
    receiverPrivateKey: privateKey
  });
};

export const hasLegacyIntegrationCredentials = (auth: TIntegrationAuths) =>
  Boolean(
    auth.accessCiphertext || auth.accessIdCiphertext || auth.refreshCiphertext || auth.awsAssumeIamRoleArnCipherText
  );

export const decryptLegacyIntegrationCredentials = (auth: TIntegrationAuths, projectKey: string) => ({
  access: decryptOptional({ ciphertext: auth.accessCiphertext, iv: auth.accessIV, tag: auth.accessTag }, projectKey),
  accessId: decryptOptional(
    { ciphertext: auth.accessIdCiphertext, iv: auth.accessIdIV, tag: auth.accessIdTag },
    projectKey
  ),
  refresh: decryptOptional(
    { ciphertext: auth.refreshCiphertext, iv: auth.refreshIV, tag: auth.refreshTag },
    projectKey
  ),
  awsAssumeIamRoleArn: decryptOptional(
    {
      ciphertext: auth.awsAssumeIamRoleArnCipherText,
      iv: auth.awsAssumeIamRoleArnIV,
      tag: auth.awsAssumeIamRoleArnTag
    },
    projectKey
  )
});

const compareIds = (a: { id: string }, b: { id: string }) => {
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
};

export const toLegacyRowStamps = ({
  secrets,
  versionIds,
  integrationAuths
}: {
  secrets: Pick<TSecrets, "id" | "version" | "updatedAt">[];
  versionIds: string[];
  integrationAuths: Pick<TIntegrationAuths, "id" | "updatedAt">[];
}): TLegacyRowStamps => ({
  secrets: secrets.map(({ id, version, updatedAt }) => ({ id, version, updatedAt })).sort(compareIds),
  versionIds: [...versionIds].sort(),
  integrationAuths: integrationAuths.map(({ id, updatedAt }) => ({ id, updatedAt })).sort(compareIds)
});

// Both sides are sorted here, since Postgres orders uuids by their bytes rather than as JavaScript strings.
export const areLegacyRowStampsEqual = (a: TLegacyRowStamps, b: TLegacyRowStamps) => {
  const left = toLegacyRowStamps(a);
  const right = toLegacyRowStamps(b);

  if (left.secrets.length !== right.secrets.length) return false;
  if (left.versionIds.length !== right.versionIds.length) return false;
  if (left.integrationAuths.length !== right.integrationAuths.length) return false;

  const sameSecrets = left.secrets.every((secret, i) => {
    const other = right.secrets[i];
    return (
      secret.id === other.id &&
      secret.version === other.version &&
      new Date(secret.updatedAt).getTime() === new Date(other.updatedAt).getTime()
    );
  });
  const sameVersions = left.versionIds.every((id, i) => id === right.versionIds[i]);
  const sameAuths = left.integrationAuths.every((auth, i) => {
    const other = right.integrationAuths[i];
    return auth.id === other.id && new Date(auth.updatedAt).getTime() === new Date(other.updatedAt).getTime();
  });

  return sameSecrets && sameVersions && sameAuths;
};

// Matches each legacy row to its upgraded copy by id, which the upgrade keeps. `read` decrypts an upgraded row and
// throws when the project's KMS key can't. Run it right after an upgrade: a secret written since shows up as
// unexpected.
export const findUpgradeProblems = <TUpgraded extends { id: string }>({
  table,
  expected,
  upgraded,
  read
}: {
  table: LegacyProjectVerificationTable;
  expected: { id: string; fields: Record<string, string> }[];
  upgraded: TUpgraded[];
  read: (row: TUpgraded) => Record<string, string>;
}): TLegacyProjectVerificationProblem[] => {
  const upgradedById = new Map(upgraded.map((row) => [row.id, row]));
  const expectedIds = new Set(expected.map(({ id }) => id));
  const problems: TLegacyProjectVerificationProblem[] = [];

  expected.forEach(({ id, fields }) => {
    const row = upgradedById.get(id);
    if (!row) {
      problems.push({ table, id, reason: LegacyProjectVerificationReason.Missing });
      return;
    }

    let actual: Record<string, string>;
    try {
      actual = read(row);
    } catch {
      problems.push({ table, id, reason: LegacyProjectVerificationReason.Undecryptable });
      return;
    }

    const differing = Object.keys(fields).filter((field) => fields[field] !== actual[field]);
    if (differing.length) {
      problems.push({ table, id, reason: LegacyProjectVerificationReason.Mismatch, fields: differing });
    }
  });

  upgraded.forEach(({ id }) => {
    if (!expectedIds.has(id)) problems.push({ table, id, reason: LegacyProjectVerificationReason.Unexpected });
  });

  return problems;
};

// Secrets whose current version has no version row (an old integration could write a secret without history). The
// upgrade adds that row: a folder's first point-in-time checkpoint only takes secrets that have one, so a rollback to
// it would delete the others.
export const findSecretsMissingCurrentVersion = <T extends Pick<TSecrets, "id" | "version">>(
  secrets: T[],
  versions: Pick<TSecretVersions, "secretId" | "version">[]
) => {
  const present = new Set(versions.map(({ secretId, version }) => `${secretId}:${version}`));
  return secrets.filter(({ id, version }) => !present.has(`${id}:${version}`));
};

export const currentVersionRowId = (secretId: string, version: number) =>
  uuidv5(`${secretId}:${version}`, CURRENT_VERSION_ID_NAMESPACE);

type TDecryptedKey = { row: Pick<TSecrets, "id" | "folderId" | "type">; key: string };

// Legacy keys were encrypted, so nothing stopped two shared secrets in one folder from having the same name, or a
// name longer than V3 stores. Either would fail the copy on a database constraint, so they are found first and
// reported by name.
export const findSecretKeyConflicts = ({
  secrets,
  versions
}: {
  secrets: TDecryptedKey[];
  versions: { key: string }[];
}) => {
  const sharedByFolderAndKey = new Map<string, { folderId: string; key: string; count: number }>();
  secrets
    .filter(({ row }) => row.type === SecretType.Shared)
    .forEach(({ row, key }) => {
      const id = `${row.folderId}:${key}`;
      const entry = sharedByFolderAndKey.get(id) ?? { folderId: row.folderId, key, count: 0 };
      entry.count += 1;
      sharedByFolderAndKey.set(id, entry);
    });

  const isTooLong = ({ key }: { key: string }) => [...key].length > MAX_SECRET_KEY_LENGTH;
  return {
    duplicateKeys: [...sharedByFolderAndKey.values()].filter(({ count }) => count > 1),
    tooLongSecretIds: secrets.filter(isTooLong).map(({ row }) => row.id),
    hasTooLongVersionKeys: versions.some(isTooLong)
  };
};

// The fields an upgrade copies unchanged, as strings the check can compare. Metadata goes through JSON, since jsonb
// reads back as whatever JSON value was stored.
export const toComparableSecretFields = (row: {
  version: number;
  type: string;
  userId?: string | null;
  folderId: string;
  skipMultilineEncoding?: boolean | null;
  reminderNote?: string | null;
  reminderRepeatDays?: number | null;
  metadata?: unknown;
}) => ({
  version: String(row.version),
  type: row.type,
  userId: row.userId ?? "",
  folderId: row.folderId,
  skipMultilineEncoding: String(Boolean(row.skipMultilineEncoding)),
  reminderNote: row.reminderNote ?? "",
  reminderRepeatDays: row.reminderRepeatDays == null ? "" : String(row.reminderRepeatDays),
  metadata: JSON.stringify(row.metadata ?? null)
});

// The lengths of secret_references_v2.environment, secretPath, targetProjectSlug and secretKey. A reference is only an
// index of what a value points at, so one that doesn't fit is left out rather than failing the project; the value
// keeps it. The same goes for one that names no secret: getAllSecretReferences parses `${@project.env}` with no
// secretKey, though its type says otherwise.
const MAX_REFERENCE_ENVIRONMENT_LENGTH = 255;
const MAX_REFERENCE_PATH_LENGTH = 255;
const MAX_REFERENCE_PROJECT_SLUG_LENGTH = 255;

export const fitsSecretReferenceColumns = ({
  environment,
  secretPath,
  secretKey,
  targetProjectSlug
}: {
  environment: string;
  secretPath: string;
  secretKey?: string;
  targetProjectSlug?: string;
}) =>
  secretKey !== undefined &&
  [...environment].length <= MAX_REFERENCE_ENVIRONMENT_LENGTH &&
  [...secretPath].length <= MAX_REFERENCE_PATH_LENGTH &&
  [...secretKey].length <= MAX_SECRET_KEY_LENGTH &&
  (targetProjectSlug === undefined || [...targetProjectSlug].length <= MAX_REFERENCE_PROJECT_SLUG_LENGTH);

export const secretKeyCiphertext = (
  secret: Pick<TSecrets, "secretKeyCiphertext" | "secretKeyIV" | "secretKeyTag">
) => ({
  ciphertext: secret.secretKeyCiphertext,
  iv: secret.secretKeyIV,
  tag: secret.secretKeyTag
});

// The first credential an integration holds, to test a candidate project key against.
export const firstIntegrationCredentialCiphertext = (auth: TIntegrationAuths): TLegacyCiphertext | undefined => {
  const candidates = [
    { ciphertext: auth.accessCiphertext, iv: auth.accessIV, tag: auth.accessTag },
    { ciphertext: auth.accessIdCiphertext, iv: auth.accessIdIV, tag: auth.accessIdTag },
    { ciphertext: auth.refreshCiphertext, iv: auth.refreshIV, tag: auth.refreshTag },
    { ciphertext: auth.awsAssumeIamRoleArnCipherText, iv: auth.awsAssumeIamRoleArnIV, tag: auth.awsAssumeIamRoleArnTag }
  ];
  const found = candidates.find(({ ciphertext, iv, tag }) => ciphertext && iv && tag);
  return found ? { ciphertext: found.ciphertext!, iv: found.iv!, tag: found.tag! } : undefined;
};
