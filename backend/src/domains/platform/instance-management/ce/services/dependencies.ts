import { TEmailDomains } from "@app/db/schemas";
import { TMembershipRecord } from "@app/domains/platform/access-control/ce/module";

export type TCacheInvalidationCache = {
  markRunning(): Promise<void>;
  clearRunning(): Promise<void>;
  isRunning(): Promise<boolean>;
};

export type TInstanceEmailDomainQuery = { offset: number; limit: number; searchTerm?: string };

export type TInstanceEmailDomainPage = {
  emailDomains: (TEmailDomains & { orgName: string | null })[];
  total: number;
};

// Email domains across every org, with no org permission or org plan check. Organizations EE implements it. It's
// passed in at mount, since ce/ never imports ee/.
export type TInstanceEmailDomains = {
  listEmailDomainsAsInstanceAdmin(query: TInstanceEmailDomainQuery): Promise<TInstanceEmailDomainPage>;
  assignEmailDomainAsInstanceAdmin(input: { orgId: string; domain: string }): Promise<TEmailDomains>;
  deleteEmailDomainAsInstanceAdmin(emailDomainId: string): Promise<TEmailDomains>;
};

// Resends a pending invite as an instance admin. Org Management implements it, passed in at mount.
export type TInstanceInvitationResends = {
  resendInvitationAsServerAdmin(input: {
    orgId: string;
    membershipId: string;
    adminUserId: string;
  }): Promise<Omit<TMembershipRecord, "roles"> & { orgId: string; role: string }>;
};

// The signed usage report of an offline instance. Legacy code still builds it.
export type TOfflineUsageReports = {
  generateUsageReportCSV(): Promise<{ csvContent: string; signature: string; filename: string }>;
};

// The newest release the legacy update check found. Null when there's none or the check is off.
export type TUpdateCheck = {
  getAvailableUpdateVersion(): Promise<string | null>;
};
