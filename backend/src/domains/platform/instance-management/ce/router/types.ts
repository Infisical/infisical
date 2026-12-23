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

// Organizations EE implements this. It's passed in at mount because ce/ can't import ee/.
export type TInstanceEmailDomains = {
  listEmailDomainsAsInstanceAdmin(query: { offset: number; limit: number; searchTerm?: string }): Promise<{
    emailDomains: (TEmailDomains & { orgName: string | null })[];
    total: number;
  }>;
  assignEmailDomainAsInstanceAdmin(input: { orgId: string; domain: string }): Promise<TEmailDomains>;
  deleteEmailDomainAsInstanceAdmin(emailDomainId: string): Promise<TEmailDomains>;
};

// Org Management implements this.
export type TInstanceInvitationResends = {
  resendInvitationAsServerAdmin(input: {
    orgId: string;
    membershipId: string;
    adminUserId?: string;
  }): Promise<Omit<TMembershipRecord, "roles"> & { orgId: string; role: string }>;
};

// Still legacy code.
export type TOfflineUsageReports = {
  generateUsageReportCSV(): Promise<{ csvContent: string; signature: string; filename: string }>;
};

// Legacy services implement the flows below, see "Legacy orchestrators" in ../../AGENTS.md.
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
    inviterUserId?: string;
  }): Promise<TOrganizations>;
  deleteOrganization(orgId: string): Promise<TOrganizations>;
  // removedByUserId is there so admins can't remove themselves. Unset for a machine identity.
  removeMember(input: {
    organizationId: string;
    membershipId: string;
    removedByUserId?: string;
  }): Promise<Omit<TOrgMemberships, "status"> & { status?: string | null }>;
};

export type TInstanceUserDeletion = {
  deleteUsers(target: { userId: string } | { userIds: string[] }): Promise<User[]>;
};

// Only waits for the first event.
export type TInstanceSetupTelemetry = {
  recordSetup(input: {
    signupMethod: InstanceSetupPlan["signupMethod"];
    user: User;
    organization: { id: string; name: string };
  }): Promise<void>;
};

export type TInstanceSettingsRouterDeps = {
  instanceSettingsService: TInstanceSettingsService;
  instanceConfigService: TInstanceConfigService;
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
    // HTTPS_ENABLED.
    secureCookies: boolean;
    // INITIAL_ORGANIZATION_NAME.
    defaultOrganizationName?: string;
  };
};

export type TInstanceOperationsRouterDeps = {
  usageReports: TOfflineUsageReports;
  scheduledJobService: TScheduledJobService;
};
