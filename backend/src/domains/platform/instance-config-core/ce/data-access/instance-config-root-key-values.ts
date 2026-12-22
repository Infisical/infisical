import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";
import { RootKeyValueTable, TRootKeyReencryptor } from "@app/domains/platform/kms-core/ce/module";

import { TInstanceConfigCache } from "../services/dependencies";

const ROOT_KEY_COLUMNS = [
  "encryptedSlackClientId",
  "encryptedSlackClientSecret",
  "encryptedSlackSigningSecret",
  "encryptedMicrosoftTeamsAppId",
  "encryptedMicrosoftTeamsClientSecret",
  "encryptedMicrosoftTeamsBotId",
  "encryptedGitHubAppConnectionClientId",
  "encryptedGitHubAppConnectionClientSecret",
  "encryptedGitHubAppConnectionSlug",
  "encryptedGitHubAppConnectionId",
  "encryptedGitHubAppConnectionPrivateKey",
  "encryptedEnvOverrides"
];

// The super_admin row's root key values, for root key re-encryption. The row is cached in Redis with its ciphertext,
// so a saved row drops the cached copy: pods would otherwise keep reading values the retiring root key wrote.
export const superAdminRootKeyValueTable = (
  connection: TStoreConnection,
  cache: Pick<TInstanceConfigCache, "clear">
): TRootKeyReencryptor =>
  new RootKeyValueTable(connection, TableName.SuperAdmin, ROOT_KEY_COLUMNS, () => cache.clear());
