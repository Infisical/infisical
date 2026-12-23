export type TCacheInvalidationCache = {
  markRunning(): Promise<void>;
  clearRunning(): Promise<void>;
  isRunning(): Promise<boolean>;
};

type TInviter = { firstName: string | null; email: string | null } | null;

// Org Management implements this.
export type TOrganizationMails = {
  signupInviteUrl(token: string, email: string, orgId: string): string;
  sendOrgInvite(input: {
    recipient: string;
    inviter: TInviter;
    organizationName: string;
    callbackUrl: string;
  }): Promise<void>;
  sendOrgAssignment(input: {
    recipient: string;
    inviter: TInviter;
    organization: { id: string; name: string };
  }): Promise<void>;
};

export type TCliRelease = { version: string; publishedAt: string; isUrgent: boolean };

export type TReleaseClient = {
  // Null when the release tag isn't readable.
  findLatestPlatformTag(): Promise<string | null>;
  listCliReleases(): Promise<TCliRelease[]>;
};

// Null when nothing readable is stored.
export type TUpdateCheckCache = {
  getLatestVersion(): Promise<string | null>;
  saveLatestVersion(version: string): Promise<void>;
  getCliReleases(): Promise<TCliRelease[] | null>;
  saveCliReleases(releases: TCliRelease[]): Promise<void>;
};
