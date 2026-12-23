export type TCacheInvalidationCache = {
  markRunning(): Promise<void>;
  clearRunning(): Promise<void>;
  isRunning(): Promise<boolean>;
};

type TInviter = { firstName: string | null; email: string | null } | null;

// The mails the admins of a new org get. Org Management implements it, passed in from domains.ts.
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
  // Null when the latest platform release has no readable tag.
  findLatestPlatformTag(): Promise<string | null>;
  // The newest published CLI releases.
  listCliReleases(): Promise<TCliRelease[]>;
};

// What the last update check found. Null when nothing readable is stored.
export type TUpdateCheckCache = {
  getLatestVersion(): Promise<string | null>;
  saveLatestVersion(version: string): Promise<void>;
  getCliReleases(): Promise<TCliRelease[] | null>;
  saveCliReleases(releases: TCliRelease[]): Promise<void>;
};
