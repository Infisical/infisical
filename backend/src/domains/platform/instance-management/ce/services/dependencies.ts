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
