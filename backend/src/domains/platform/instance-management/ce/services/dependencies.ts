import { TEmailDomains, TOrganizations, TOrgMemberships } from "@app/db/schemas";
import { TMembershipRecord } from "@app/domains/platform/access-control/ce/module";
import { TUserTokens, User } from "@app/domains/platform/user-accounts/ce/module";

import type { InstanceSetupPlan } from "../models/instance-setup-plan";
import type { TInstanceAdminIdentity } from "./instance-setup/service";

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

// The flows below still hold a transaction around legacy code (see "Legacy orchestrators" in ../../AGENTS.md), so
// legacy services implement them and they're passed in at mount.
export type TInstanceSetupFlow = {
  setUp(input: { plan: InstanceSetupPlan; client: { ip: string; userAgent: string } }): Promise<{
    user: ReturnType<User["toJSON"]>;
    organization: TOrganizations;
    adminIdentity: TInstanceAdminIdentity | null;
    tokens: TUserTokens | null;
  }>;
};

export type TInstanceOrganizationFlows = {
  createOrganization(input: {
    name: string;
    inviteAdminEmails: string[];
    inviterUserId: string;
  }): Promise<TOrganizations>;
  deleteOrganization(orgId: string): Promise<TOrganizations>;
  // removedByUserId is the acting admin when it's a user, so they can't remove themselves.
  removeMember(input: {
    organizationId: string;
    membershipId: string;
    removedByUserId?: string;
  }): Promise<Omit<TOrgMemberships, "status"> & { status?: string | null }>;
};

export type TInstanceUserDeletion = {
  deleteUsers(target: { userId: string } | { userIds: string[] }): Promise<ReturnType<User["toJSON"]>[]>;
};

// Product analytics for a finished setup. Only the first event is awaited.
export type TInstanceSetupTelemetry = {
  recordSetup(input: {
    plan: InstanceSetupPlan;
    user: { id: string; username: string; email?: string | null; firstName?: string | null; lastName?: string | null };
    organization: { id: string; name: string };
  }): Promise<void>;
};
