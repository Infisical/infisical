// Where the server got the project key from. None is only possible for a project with no secrets, which moves without
// decrypting anything.
export enum LegacyProjectKeySource {
  ProjectBot = "project-bot",
  ServerHeldMemberKey = "server-held-member-key",
  None = "none"
}

export type TMigrateLegacyProjectDTO = {
  projectId: string;
  // Runs every step but the history commit, then rolls the transaction back. A project or org without its KMS keys
  // yet is encrypted with a throwaway key instead, so none are made.
  dryRun: boolean;
  // The most secrets, secret versions and folders to handle; a bigger project is refused before any of it is read.
  // Defaults to DEFAULT_MAX_PROJECT_ROWS.
  maxProjectRows?: number;
  // The most bytes of encrypted secret data to load; a bigger project is refused before any of it is read. Defaults to
  // DEFAULT_MAX_PROJECT_BYTES.
  maxProjectBytes?: number;
};

export type TLegacyProjectMigrationResult = {
  projectId: string;
  orgId: string;
  fromVersion: number;
  dryRun: boolean;
  keySource: LegacyProjectKeySource;
  secrets: number;
  secretVersions: number;
  // Version rows written for secrets whose current version had none, included in secretVersions.
  addedCurrentVersions: number;
  // Versions of deleted secrets in a project with no secrets left, which move without their history.
  droppedSecretVersions: number;
  integrationAuths: number;
  // Integration credentials a project with no key still held, left unreadable rather than blocking the move.
  skippedIntegrationAuths: number;
};

export enum LegacyProjectVerificationTable {
  Secrets = "secrets",
  SecretVersions = "secret-versions",
  IntegrationAuths = "integration-auths"
}

export enum LegacyProjectVerificationReason {
  // The legacy row has no upgraded copy.
  Missing = "missing",
  // The upgraded copy exists but the project's KMS key can't decrypt it.
  Undecryptable = "undecryptable",
  // The upgraded copy decrypts to something other than the legacy row.
  Mismatch = "mismatch",
  // An upgraded row with no legacy row behind it.
  Unexpected = "unexpected"
}

// Names the row and the fields that differ, never their values.
export type TLegacyProjectVerificationProblem = {
  table: LegacyProjectVerificationTable;
  id: string;
  reason: LegacyProjectVerificationReason;
  fields?: string[];
};

export type TLegacyProjectVerificationResult = {
  projectId: string;
  orgId: string;
  secrets: number;
  secretVersions: number;
  integrationAuths: number;
  problems: TLegacyProjectVerificationProblem[];
};

export type TLegacyProjectMigrationCandidate = {
  id: string;
  orgId: string;
  version: number;
};

export type TLegacyRowStamps = {
  secrets: { id: string; version: number; updatedAt: Date }[];
  versionIds: string[];
  integrationAuths: { id: string; updatedAt: Date }[];
};

export enum LegacyProjectMigrationSweepPhase {
  // Projects with no secrets go first: they move without decrypting anything.
  NoSecrets = "no-secrets",
  WithSecrets = "with-secrets"
}

export type TLegacyProjectMigrationSweepStats = {
  succeeded: number;
  failed: number;
};

export type TLegacyProjectMigrationSweepPayload = {
  runId: string;
  phase: LegacyProjectMigrationSweepPhase;
  afterId?: string;
  stats: TLegacyProjectMigrationSweepStats;
};
