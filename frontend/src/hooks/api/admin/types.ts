import { Identity } from "@app/hooks/api/identities/types";
import { OrgMembershipStatus } from "@app/hooks/api/organization/types";

import { Organization, User } from "../types";

export enum LoginMethod {
  EMAIL = "email",
  GOOGLE = "google",
  GITHUB = "github",
  GITLAB = "gitlab",
  SAML = "saml",
  LDAP = "ldap",
  OIDC = "oidc"
}

export enum SuperAdminErrorCode {
  AuthMethodLockout = "SUPER_ADMIN_AUTH_METHOD_LOCKOUT",
  InvalidSetupToken = "SUPER_ADMIN_INVALID_SETUP_TOKEN"
}

export type TPasswordPolicyRequirement = {
  code: string;
  message: string;
  validationMessage: string;
  isPrimary: boolean;
  patterns: string[];
  flags?: string;
  maxConsecutiveCharacters?: number;
  shouldMatch: boolean;
};

export type TPasswordPolicy = {
  requirements: TPasswordPolicyRequirement[];
};

export type OrganizationWithProjects = Organization & {
  members: {
    user: {
      id: string;
      email: string | null;
      username: string;
      firstName: string | null;
      lastName: string | null;
    };
    membershipId: string;
    status: OrgMembershipStatus;
    role: string;
    roleId: string | null;
  }[];
  projects: {
    name: string;
    id: string;
    slug: string;
    createdAt: string;
  }[];
};

export type TGetOrganizationsResponse = {
  organizations: OrganizationWithProjects[];
  total: number;
};

export type TGetIdentitiesResponse = {
  identities: Identity[];
  total: number;
};

export type TGetUsersResponse = {
  users: User[];
  total: number;
};

export type TServerConfig = {
  initialized: boolean;
  allowSignUp: boolean;
  allowedSignUpDomain?: string | null;
  disableAuditLogStorage: boolean;
  defaultAuthOrgSlug: string | null;
  defaultAuthOrgId: string | null;
  defaultAuthOrgAuthMethod?: string | null;
  defaultAuthOrgAuthEnforced?: boolean | null;
  enabledLoginMethods: LoginMethod[] | null;
  passwordPolicy: TPasswordPolicy;
  pkcs12PasswordPolicy: TPasswordPolicy;
  authConsentContent?: string;
  pageFrameContent?: string;
  allowedStorageHostnames?: string[] | null;
  invalidatingCache: boolean;
  envOverrides?: Record<string, string>;
  isPublicSecretSharingDisabled?: boolean;
  v4RolloutPercentage?: number;
  isClickhouseAuditLogEnabled?: boolean;
  // Only sent to signed-in callers. Infrastructure Management is internal and hidden unless set.
  isInfraManagementEnabled?: boolean;
  isInstanceSetupTokenRequired?: boolean;
  // The most secrets one batch request may include, null when the instance sets no limit
  maxSecretsPerBatchRequest?: number | null;
  // populated on self-hosted instances when a newer release than the running version exists
  latestAvailableVersion?: string | null;
  // Super admin-only fields (omitted for non-super-admin callers)
  instanceId?: string;
  createdAt?: string;
  trustLdapEmails?: boolean;
  onboardingCompleted?: boolean;
  isSecretScanningDisabled?: boolean;
  kubernetesAutoFetchServiceAccountToken?: boolean;
  isMigrationModeOn?: boolean;
  fipsEnabled?: boolean;
  paramsFolderSecretDetectionEnabled?: boolean;
  isOfflineUsageReportsEnabled?: boolean;
};

export type TUpdateServerConfigDTO = {
  slackClientId?: string;
  slackClientSecret?: string;
  slackSigningSecret?: string;
  microsoftTeamsAppId?: string;
  microsoftTeamsClientSecret?: string;
  microsoftTeamsBotId?: string;
  gitHubAppConnectionClientId?: string;
  gitHubAppConnectionClientSecret?: string;
  gitHubAppConnectionSlug?: string;
  gitHubAppConnectionId?: string;
  gitHubAppConnectionPrivateKey?: string;
  envOverrides?: Record<string, string>;
} & Partial<TServerConfig>;

export type TCreateAdminUserDTO = {
  email: string;
  password: string;
  firstName: string;
  lastName?: string;
  organizationName?: string;
  setupToken?: string;
};

export type AdminGetOrganizationsFilters = {
  searchTerm?: string;
  limit?: number;
  offset?: number;
};

export type AdminGetUsersFilters = {
  limit?: number;
  offset?: number;
  searchTerm?: string;
  adminsOnly?: boolean;
};

export type AdminGetIdentitiesFilters = {
  limit?: number;
  offset?: number;
  searchTerm?: string;
};

export type AdminEmailDomain = {
  id: string;
  orgId: string;
  domain: string;
  verificationMethod: string;
  status: string;
  verifiedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  orgName: string | null;
};

export type AdminGetEmailDomainsFilters = {
  limit?: number;
  offset?: number;
  searchTerm?: string;
};

export type TGetEmailDomainsResponse = {
  emailDomains: AdminEmailDomain[];
  total: number;
};

export type TAdminCreateEmailDomainDTO = {
  orgId: string;
  domain: string;
};

export type AdminIntegrationsConfig = {
  slack: {
    clientId: string;
    clientSecret: string;
    signingSecret: string;
  };
  microsoftTeams: {
    appId: string;
    clientSecret: string;
    botId: string;
  };
  gitHubAppConnection: {
    clientId: string;
    clientSecret: string;
    appSlug: string;
    appId: string;
    privateKey: string;
  };
};

export type TGetServerRootKmsEncryptionDetails = {
  strategies: {
    strategy: RootKeyEncryptionStrategy;
    enabled: boolean;
  }[];
};

export enum RootKeyEncryptionStrategy {
  Software = "SOFTWARE",
  HSM = "HSM"
}

export enum CacheType {
  ALL = "all",
  SECRETS = "secrets"
}

export type TInvalidateCacheDTO = {
  type: CacheType;
};

export type TGetInvalidatingCacheStatus = {
  invalidating: boolean;
};

export interface TGetEnvOverrides {
  [key: string]: {
    name: string;
    fields: { key: string; value: string; hasEnvEntry: boolean; description?: string }[];
  };
}

export type TUsageReportResponse = {
  filename: string;
  csvContent: string;
  signature: string;
};

export type TCreateOrganizationDTO = {
  name: string;
  inviteAdminEmails: string[];
};

export type TResendOrgInviteDTO = {
  organizationId: string;
  membershipId: string;
};

export type TEncryptionRootKey = {
  encryptionStrategy: string | null;
  active: { label: string | null; name: string | null; activatedAt: string };
  staged: { label: string | null; name: string | null; createdAt: string } | null;
  expiring: {
    label: string | null;
    name: string | null;
    supersededAt: string;
    lastResolvedAt: string | null;
    expiresAt: string;
  } | null;
};

export type TEncryptionKeyRotation = {
  label: string;
  name: string | null;
  activatedAt: string;
  supersededAt: string | null;
  retiredAt: string | null;
};

export type TEncryptionKeyRotationsPage = {
  rotations: TEncryptionKeyRotation[];
  totalCount: number;
};

export type TCreatedEncryptionKeyRotation = {
  label: string;
  name: string | null;
  key: string;
  removesExpiringKey?: {
    label: string | null;
    name: string | null;
    lastResolvedAt: string | null;
  };
};

export type TUpdateEncryptionKeyNameDTO = {
  label: string;
  name: string | null;
};

export type TDeleteStagedEncryptionKeyDTO = {
  label: string;
};

export type TDeleteExpiringEncryptionKeyDTO = {
  label: string;
  force?: boolean;
};

export type TInternalRootKeyGenerationStatus = "staged" | "active" | "retiring" | "retired";

export type TInternalRootKeyGeneration = {
  version: number;
  status: TInternalRootKeyGenerationStatus;
  activatedAt: string | null;
  retiredAt: string | null;
};

export type TCreatedInternalRootKeyRotation = {
  version: number;
  createdAt: string;
};

export type TInternalRootKeyReencryptionStatus =
  | "idle"
  | "not_started"
  | "in_progress"
  | "complete";

export type TInternalRootKeyReencryptionProgress = {
  status: TInternalRootKeyReencryptionStatus;
  fromVersion: number | null;
  toVersion: number | null;
  progress: number;
  startedAt: string | null;
  completedAt: string | null;
  lastError: string | null;
};

export type TRetireInternalRootKeyDTO = {
  version: number;
};
