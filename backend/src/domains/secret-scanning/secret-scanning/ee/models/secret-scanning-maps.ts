import { SecretScanningDataSource } from "./secret-scanning-enums";

export const SECRET_SCANNING_DATA_SOURCE_NAME_MAP: Record<SecretScanningDataSource, string> = {
  [SecretScanningDataSource.GitHub]: "GitHub",
  [SecretScanningDataSource.Bitbucket]: "Bitbucket",
  [SecretScanningDataSource.GitLab]: "GitLab"
};

export const AUTO_SYNC_DESCRIPTION_HELPER: Record<SecretScanningDataSource, { verb: string; noun: string }> = {
  [SecretScanningDataSource.GitHub]: { verb: "push", noun: "repositories" },
  [SecretScanningDataSource.Bitbucket]: { verb: "push", noun: "repositories" },
  [SecretScanningDataSource.GitLab]: { verb: "push", noun: "projects" }
};
