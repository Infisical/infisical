export type TExpiringClientSecret = {
  id: string;
  description: string;
  clientSecretPrefix: string;
  identityId: string;
  identityName: string;
  expiresAt: Date;
};

export type TExpiringTokenAuthToken = {
  id: string;
  name: string | null;
  identityId: string;
  identityName: string;
  expiresAt: Date;
};

// Credentials expiring after asOf and up to asOf + alertBeforeInterval + leadInterval (Postgres intervals).
export type TExpiringCredentialScan = {
  orgId: string;
  projectId?: string | null;
  identityId?: string | null;
  alertBeforeInterval: string;
  leadInterval: string;
  asOf: Date;
};

// What the identity credential alert reads. A scan returns only identities the alert's org owns and has as members:
// an org-scoped scan leaves out project-owned identities, and a project-scoped one keeps org-owned identities and the
// project's own that are members of the project.
export type TCredentialAlertStore = {
  findExpiringClientSecrets(scan: TExpiringCredentialScan): Promise<TExpiringClientSecret[]>;
  // Tokens revoked through a per-token revocation marker are left out, as a revoked flag would be.
  findExpiringTokenAuthTokens(scan: TExpiringCredentialScan): Promise<TExpiringTokenAuthToken[]>;
  // Only identities the org owns.
  listIdentityNames(input: { identityIds: string[]; orgId: string }): Promise<{ id: string; name: string }[]>;
};
