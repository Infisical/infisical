import { TEmailDomains, TOrganizations, TOrgMemberships } from "@app/db/schemas";
import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import { TMembershipRecord } from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TUserTokens, User } from "@app/domains/platform/user-accounts/ce/module";

import type { InstanceSetupPlan } from "../models/instance-setup-plan";
import { TCacheInvalidationService } from "../services/cache-invalidation/service";
import { TInstanceEncryptionService } from "../services/instance-encryption/service";
import { TInstanceIdentityService } from "../services/instance-identities/service";
import { TInstanceOrganizationService } from "../services/instance-organizations/service";
import { TInstanceSettingsService } from "../services/instance-settings/service";
import type { TInstanceAdminIdentity } from "../services/instance-setup/service";
import { TScheduledJobService } from "../services/scheduled-jobs/service";

// Email domains across every org, with no org permission or org plan check. Organizations EE implements it. It's
// passed in at mount, since ce/ never imports ee/.
export type TInstanceEmailDomains = {
  listEmailDomainsAsInstanceAdmin(query: { offset: number; limit: number; searchTerm?: string }): Promise<{
    emailDomains: (TEmailDomains & { orgName: string | null })[];
    total: number;
  }>;
  assignEmailDomainAsInstanceAdmin(input: { orgId: string; domain: string }): Promise<TEmailDomains>;
  deleteEmailDomainAsInstanceAdmin(emailDomainId: string): Promise<TEmailDomains>;
};

// Resends a pending invite as an instance admin. Org Management implements it, passed in at mount.
export type TInstanceInvitationResends = {
  resendInvitationAsServerAdmin(input: {
    orgId: string;
    membershipId: string;
    // Unset when a machine identity resends.
    adminUserId?: string;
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
  setUpFromConsole(input: {
    plan: InstanceSetupPlan;
    client: { ip: string; userAgent: string };
  }): Promise<{ user: User; organization: TOrganizations; tokens: TUserTokens }>;
  bootstrap(input: {
    plan: InstanceSetupPlan;
  }): Promise<{ user: User; organization: TOrganizations; adminIdentity: TInstanceAdminIdentity }>;
};

export type TInstanceOrganizationFlows = {
  createOrganization(input: {
    name: string;
    inviteAdminEmails: string[];
    // Unset when a machine identity creates the org.
    inviterUserId?: string;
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
  deleteUsers(target: { userId: string } | { userIds: string[] }): Promise<User[]>;
};

// Product analytics for a finished setup. Only the first event is awaited.
export type TInstanceSetupTelemetry = {
  recordSetup(input: {
    signupMethod: InstanceSetupPlan["signupMethod"];
    user: User;
    organization: { id: string; name: string };
  }): Promise<void>;
};

// Passed in at mount. Routes never read from server.services.
export type TInstanceSettingsRouterDeps = {
  instanceSettingsService: TInstanceSettingsService;
  instanceConfigService: TInstanceConfigService;
  updateCheck: TUpdateCheck;
};

export type TInstanceIdentityRouterDeps = { instanceIdentityService: TInstanceIdentityService };

export type TInstanceEmailDomainRouterDeps = { instanceEmailDomains: TInstanceEmailDomains };

export type TInstanceCacheRouterDeps = {
  cacheInvalidationService: TCacheInvalidationService;
  telemetry: TTelemetryRecorder;
};

export type TInstanceEncryptionRouterDeps = {
  instanceEncryptionService: TInstanceEncryptionService;
  kmsRootKeyService: TKmsRootKeyService;
};

export type TInstanceOrganizationRouterDeps = {
  instanceOrganizationService: TInstanceOrganizationService;
  invitationResends: TInstanceInvitationResends;
  organizationFlows: TInstanceOrganizationFlows;
  telemetry: TTelemetryRecorder;
};

export type TInstanceUserRouterDeps = { userDeletion: TInstanceUserDeletion };

export type TInstanceSetupRouterDeps = {
  instanceSetup: TInstanceSetupFlow;
  setupTelemetry: TInstanceSetupTelemetry;
  config: {
    // HTTPS_ENABLED: the refresh token cookie is sent over HTTPS only.
    secureCookies: boolean;
    // INITIAL_ORGANIZATION_NAME.
    defaultOrganizationName?: string;
  };
};

export type TInstanceOperationsRouterDeps = {
  usageReports: TOfflineUsageReports;
  scheduledJobService: TScheduledJobService;
};
