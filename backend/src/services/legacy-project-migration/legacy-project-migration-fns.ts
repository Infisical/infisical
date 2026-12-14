import { SecretKeyEncoding, TIntegrationAuths, TProjectBots, TSecrets } from "@app/db/schemas";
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

type TLegacyCiphertext = { ciphertext: string; iv: string; tag: string };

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

// Returns nothing for a bot that never received the project key (most V1 bots were never turned on).
export const getProjectKeyFromBot = (bot: TProjectBots & { sender: { publicKey?: string | null } }) => {
  if (!bot.isActive || !bot.encryptedProjectKey || !bot.encryptedProjectKeyNonce || !bot.sender.publicKey) {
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
