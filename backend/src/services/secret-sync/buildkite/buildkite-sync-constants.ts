import RE2 from "re2";

import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const BUILDKITE_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Buildkite",
  destination: SecretSync.Buildkite,
  connection: AppConnectionProvider.Buildkite,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};

const BUILDKITE_SECRET_KEY_PATTERN = new RE2(/^[A-Za-z][A-Za-z0-9_]{0,254}$/);
const BUILDKITE_RESERVED_KEY_PREFIX = new RE2(/^(buildkite|bk)/i);

export const BUILDKITE_SECRET_KEY_RULE =
  "Buildkite secret keys must start with a letter, contain only letters, digits and underscores, be at most 255 characters, and can't start with 'buildkite' or 'bk' in any case.";

export const isValidBuildkiteSecretKey = (key: string) =>
  BUILDKITE_SECRET_KEY_PATTERN.test(key) && !BUILDKITE_RESERVED_KEY_PREFIX.test(key);

// Buildkite documents 8 KB but accepts up to this many bytes, and answers anything larger with a 500 rather than a
// validation error
export const BUILDKITE_MAX_SECRET_VALUE_BYTES = 32_767;

export const BUILDKITE_MAX_PIPELINES = 100;
