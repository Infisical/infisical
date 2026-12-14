export enum LegacyProjectMigrationMode {
  Off = "off",
  DryRun = "dry-run",
  Migrate = "migrate"
}

// Where the server got the project key from. None is only possible for a project with no secrets, which moves without
// decrypting anything.
export enum LegacyProjectKeySource {
  ProjectBot = "project-bot",
  ServerHeldMemberKey = "server-held-member-key",
  MemberPassword = "member-password",
  None = "none"
}

export type TMigrateLegacyProjectDTO = {
  projectId: string;
  // Runs every step, then rolls the transaction back.
  dryRun: boolean;
  // For a project the server can't unlock by itself: a member's password from before their keys left the browser.
  memberPassword?: { userId: string; password: string };
};

export type TLegacyProjectMigrationResult = {
  projectId: string;
  orgId: string;
  fromVersion: number;
  dryRun: boolean;
  keySource: LegacyProjectKeySource;
  secrets: number;
  secretVersions: number;
  // Versions of deleted secrets in a project with no secrets left, which move without their history.
  droppedSecretVersions: number;
  integrationAuths: number;
  // Integration credentials a project with no key still held, left unreadable rather than blocking the move.
  skippedIntegrationAuths: number;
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
  mode: LegacyProjectMigrationMode.DryRun | LegacyProjectMigrationMode.Migrate;
  phase: LegacyProjectMigrationSweepPhase;
  afterId?: string;
  stats: TLegacyProjectMigrationSweepStats;
};
