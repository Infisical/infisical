import { AbilityBuilder, createMongoAbility, ForcedSubject, MongoAbility } from "@casl/ability";
import picomatch from "picomatch";
import { z } from "zod";

import { ProjectMembershipRole } from "@app/db/schemas";
import { canonicalizeSecretPathCondition, conditionsMatcher, PermissionConditionOperators } from "@app/lib/casl";
import {
  CASL_ACTION_SCHEMA_ENUM,
  CASL_ACTION_SCHEMA_NATIVE_ENUM,
  PermissionConditionSchema,
  UnpackedPermissionSchema
} from "@app/lib/casl/permission-schemas";

export enum ProjectPermissionActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

export enum ProjectPermissionSecretFolderActions {
  ManageAccess = "manage-access"
}

export enum ProjectPermissionCommitsActions {
  Read = "read",
  PerformRollback = "perform-rollback"
}

export enum ProjectPermissionCertificateAuthorityActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  IssueCACertificate = "issue-ca-certificate",
  SignIntermediate = "sign-intermediate"
}

export enum ProjectPermissionCertificateActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  ReadPrivateKey = "read-private-key",
  Import = "import"
}

export enum ProjectPermissionSecretActions {
  DescribeAndReadValue = "read",
  DescribeSecret = "describeSecret",
  ReadValue = "readValue",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

export enum ProjectPermissionCmekActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  Encrypt = "encrypt",
  Decrypt = "decrypt",
  Sign = "sign",
  Verify = "verify",
  GenerateMac = "generate-mac",
  VerifyMac = "verify-mac",
  Rotate = "rotate",
  ExportPrivateKey = "export-private-key",
  PublishPublicKey = "publish-public-key"
}

export enum ProjectPermissionDynamicSecretActions {
  ReadRootCredential = "read-root-credential",
  CreateRootCredential = "create-root-credential",
  EditRootCredential = "edit-root-credential",
  DeleteRootCredential = "delete-root-credential",
  Lease = "lease"
}

export enum ProjectPermissionIdentityActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  GrantPrivileges = "grant-privileges",
  AssignRole = "assign-role",
  AssignAdditionalPrivileges = "assign-additional-privileges",
  AssumePrivileges = "assume-privileges",
  RevokeAuth = "revoke-auth",
  EditAuth = "edit-auth",
  CreateToken = "create-token",
  GetToken = "get-token",
  DeleteToken = "delete-token"
}

export enum ProjectPermissionMemberActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  GrantPrivileges = "grant-privileges",
  AssignRole = "assign-role",
  AssignAdditionalPrivileges = "assign-additional-privileges",
  AssumePrivileges = "assume-privileges"
}

export enum ProjectPermissionGroupActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  GrantPrivileges = "grant-privileges",
  AssignRole = "assign-role"
}

export enum ProjectPermissionPkiTemplateActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  IssueCert = "issue-cert",
  ListCerts = "list-certs"
}

export enum ProjectPermissionCertificatePolicyActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

export enum ProjectPermissionPkiSubscriberActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  IssueCert = "issue-cert",
  ListCerts = "list-certs"
}

export enum ProjectPermissionCertificateProfileActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  IssueCert = "issue-cert",
  RevealAcmeEabSecret = "reveal-acme-eab-secret",
  RotateAcmeEabSecret = "rotate-acme-eab-secret",
  ManageApplicationAttachments = "manage-application-attachments"
}

export enum ProjectPermissionApplicationActions {
  Read = "read",
  List = "list",
  Create = "create"
}

export enum ProjectPermissionSecretSyncActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  SyncSecrets = "sync-secrets",
  ImportSecrets = "import-secrets",
  RemoveSecrets = "remove-secrets"
}

export enum ProjectPermissionSecretValidationRuleActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

export enum ProjectPermissionPkiSyncActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  SyncCertificates = "sync-certificates",
  ImportCertificates = "import-certificates",
  RemoveCertificates = "remove-certificates",
  SetPostSyncCommand = "set-post-sync-command",
  SetHealthCheckCommand = "set-health-check-command",
  SetTargetHost = "set-target-host"
}

export enum ProjectPermissionPkiDiscoveryActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  RunScan = "run-scan"
}

export enum ProjectPermissionPkiCertificateInstallationActions {
  Read = "read",
  Edit = "edit",
  Delete = "delete"
}

export enum ProjectPermissionCodeSigningActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  Sign = "sign"
}

export enum ProjectPermissionSecretRotationActions {
  Read = "read",
  ReadGeneratedCredentials = "read-generated-credentials",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  RotateSecrets = "rotate-secrets"
}

export enum ProjectPermissionKmipActions {
  CreateClients = "create-clients",
  UpdateClients = "update-clients",
  DeleteClients = "delete-clients",
  ReadClients = "read-clients",
  GenerateClientCertificates = "generate-client-certificates"
}

export enum ProjectPermissionSecretScanningDataSourceActions {
  Read = "read-data-sources",
  Create = "create-data-sources",
  Edit = "edit-data-sources",
  Delete = "delete-data-sources",
  TriggerScans = "trigger-data-source-scans",
  ReadScans = "read-data-source-scans",
  ReadResources = "read-data-source-resources"
}

export enum ProjectPermissionAppConnectionActions {
  Read = "read-app-connections",
  Create = "create-app-connections",
  Edit = "edit-app-connections",
  Delete = "delete-app-connections",
  Connect = "connect-app-connections",
  RotateCredentials = "rotate-credentials"
}

export enum ProjectPermissionHsmConnectorActions {
  Read = "read-hsm-connectors",
  Create = "create-hsm-connectors",
  Edit = "edit-hsm-connectors",
  Delete = "delete-hsm-connectors",
  Test = "test-hsm-connectors",
  Attach = "attach-hsm-connectors"
}

export enum ProjectPermissionSecretScanningFindingActions {
  Read = "read-findings",
  Update = "update-findings"
}

export enum ProjectPermissionSecretScanningConfigActions {
  Read = "read-configs",
  Update = "update-configs"
}

export enum ProjectPermissionSecretEventActions {
  SubscribeToCreationEvents = "subscribe-to-creation-events",
  SubscribeToUpdateEvents = "subscribe-to-update-events",
  SubscribeToDeleteEvents = "subscribe-to-deletion-events",
  SubscribeToImportMutationEvents = "subscribe-to-import-mutation-events"
}

export enum ProjectPermissionAuditLogsActions {
  Read = "read",
  Edit = "edit"
}

export enum ProjectPermissionInsightsActions {
  Read = "read",
  GenerateReport = "generate-report",
  DeleteReport = "delete-report"
}

export enum ProjectPermissionHoneyTokenActions {
  Read = "read",
  ReadCredentials = "read-credentials",
  Create = "create",
  Edit = "edit",
  Reset = "reset",
  Revoke = "revoke"
}

export enum ProjectPermissionProxiedServiceActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  Proxy = "proxy",
  ReportUsage = "report-usage"
}

// Use lets a session carry the bundle, and name its services and skills one by one, without access to them directly.
export enum ProjectPermissionAgentVaultAccessBundleActions {
  Read = "read",
  Use = "use",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

// Read, Edit and Revoke reach every session, or with an actorId condition only the caller's own (or only everyone
// else's).
export enum ProjectPermissionAgentVaultSessionActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Revoke = "revoke",
  CreateWithInlineServices = "create-with-inline-services",
  CreateWithInlineSkills = "create-with-inline-skills"
}

// A delegation sets which users a machine identity may start sessions on behalf of, whose sessions then send those
// users' personal values. Both actions also take the same action on that machine identity.
export enum ProjectPermissionAgentVaultDelegationActions {
  Read = "read",
  Edit = "edit"
}

// Global variables only. A personal variable belongs to the actor who saved it, and no permission reaches another's.
export enum ProjectPermissionAgentVaultVariableActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  ReadValue = "read-value"
}

export enum ProjectPermissionAgentVaultProxyActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  // Issuing a replacement enrollment token mints a credential that enrolls a new box, so it is not Edit.
  IssueToken = "issue-token",
  Revoke = "revoke"
}

export enum ProjectPermissionAgentVaultSkillActions {
  Read = "read",
  Use = "use",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

// Edit can widen what a service's stored values are used for at its destination (methods, paths, tools), but a move to
// another destination has to send them again, so Edit never delivers a stored value somewhere new.
export enum ProjectPermissionAgentVaultServiceActions {
  Read = "read",
  Use = "use",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

export enum ProjectPermissionAgentVaultHookActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

export enum ProjectPermissionApprovalRequestActions {
  Read = "read",
  Create = "create"
}

export enum ProjectPermissionApprovalRequestGrantActions {
  Read = "read",
  Revoke = "revoke"
}

export enum ProjectPermissionProjectFolderGrantActions {
  ReadGrant = "read-grant",
  CreateGrant = "create-grant",
  RevokeGrant = "revoke-grant"
}

export enum ProjectPermissionSecretApprovalRequestActions {
  Read = "read"
}

export const isCustomProjectRole = (slug: string) =>
  !Object.values(ProjectMembershipRole).includes(slug as ProjectMembershipRole);

export enum ProjectPermissionSub {
  Role = "role",
  Member = "member",
  Groups = "groups",
  Settings = "settings",
  Integrations = "integrations",
  Webhooks = "webhooks",
  ServiceTokens = "service-tokens",
  Environments = "environments",
  Tags = "tags",
  AuditLogs = "audit-logs",
  IpAllowList = "ip-allowlist",
  Project = "workspace",
  Secrets = "secrets",
  SecretFolders = "secret-folders",
  SecretImports = "secret-imports",
  DynamicSecrets = "dynamic-secrets",
  SecretRollback = "secret-rollback",
  SecretApproval = "secret-approval",
  SecretApprovalRequest = "secret-approval-request",
  SecretRotation = "secret-rotation",
  Commits = "commits",
  Identity = "identity",
  CertificateAuthorities = "certificate-authorities",
  Certificates = "certificates",
  CertificateTemplates = "certificate-templates",
  PkiSubscribers = "pki-subscribers",
  PkiAlerts = "pki-alerts",
  PkiCollections = "pki-collections",
  CertificateInventoryViews = "certificate-inventory-views",
  Kms = "kms",
  Cmek = "cmek",
  SecretSyncs = "secret-syncs",
  SecretValidationRules = "secret-validation-rules",
  PkiSyncs = "pki-syncs",
  PkiDiscovery = "pki-discovery",
  PkiCertificateInstallations = "pki-certificate-installations",
  CodeSigners = "code-signers",
  Kmip = "kmip",
  SecretScanningDataSources = "secret-scanning-data-sources",
  SecretScanningFindings = "secret-scanning-findings",
  SecretScanningConfigs = "secret-scanning-configs",
  SecretEventSubscriptions = "secret-event-subscriptions",
  AppConnections = "app-connections",
  HsmConnectors = "hsm-connectors",
  CertificateProfiles = "certificate-profiles",
  CertificatePolicies = "certificate-policies",
  Application = "certificate-application",
  ApprovalRequests = "approval-requests",
  ApprovalRequestGrants = "approval-request-grants",
  ProjectFolderGrant = "project-folder-grant",
  HoneyTokens = "honey-tokens",
  ProxiedServices = "proxied-services",
  AgentVaultAccessBundles = "agent-vault-access-bundles",
  AgentVaultSessions = "agent-vault-sessions",
  AgentVaultProxies = "agent-vault-proxies",
  AgentVaultSkills = "agent-vault-skills",
  AgentVaultServices = "agent-vault-services",
  AgentVaultVariables = "agent-vault-variables",
  AgentVaultHooks = "agent-vault-hooks",
  AgentVaultDelegations = "agent-vault-delegations",
  Insights = "insights"
}

// Structure: { [subject]: { [action]: allowedConditionKeys[] } }
// Actions without restrictions (undefined or not in map) allow all conditions
export type ActionAllowedConditionsType = Partial<Record<ProjectPermissionSub, Partial<Record<string, string[]>>>>;

export const ActionAllowedConditions: ActionAllowedConditionsType = {
  [ProjectPermissionSub.Member]: {
    [ProjectPermissionMemberActions.GrantPrivileges]: [
      "userEmail",
      "assignableRole",
      "assignableSubject",
      "assignableAction"
    ],
    [ProjectPermissionMemberActions.AssignRole]: ["userEmail", "assignableRole"],
    [ProjectPermissionMemberActions.AssignAdditionalPrivileges]: ["userEmail", "assignableSubject", "assignableAction"],
    [ProjectPermissionMemberActions.AssumePrivileges]: ["userEmail"]
  },
  [ProjectPermissionSub.Identity]: {
    [ProjectPermissionIdentityActions.Read]: ["identityId"],
    [ProjectPermissionIdentityActions.Create]: [],
    [ProjectPermissionIdentityActions.Edit]: ["identityId"],
    [ProjectPermissionIdentityActions.Delete]: ["identityId"],
    [ProjectPermissionIdentityActions.GrantPrivileges]: [
      "identityId",
      "assignableRole",
      "assignableSubject",
      "assignableAction"
    ],
    [ProjectPermissionIdentityActions.AssignRole]: ["identityId", "assignableRole"],
    [ProjectPermissionIdentityActions.AssignAdditionalPrivileges]: [
      "identityId",
      "assignableSubject",
      "assignableAction"
    ],
    [ProjectPermissionIdentityActions.AssumePrivileges]: ["identityId"],
    [ProjectPermissionIdentityActions.RevokeAuth]: ["identityId"],
    [ProjectPermissionIdentityActions.EditAuth]: ["identityId"],
    [ProjectPermissionIdentityActions.CreateToken]: ["identityId"],
    [ProjectPermissionIdentityActions.GetToken]: ["identityId"],
    [ProjectPermissionIdentityActions.DeleteToken]: ["identityId"]
  },
  [ProjectPermissionSub.Groups]: {
    [ProjectPermissionGroupActions.GrantPrivileges]: ["groupName", "assignableRole"],
    [ProjectPermissionGroupActions.AssignRole]: ["groupName", "assignableRole"]
  },
  // Create has no id to name yet.
  [ProjectPermissionSub.AgentVaultAccessBundles]: {
    [ProjectPermissionAgentVaultAccessBundleActions.Create]: []
  },
  [ProjectPermissionSub.AgentVaultServices]: {
    [ProjectPermissionAgentVaultServiceActions.Create]: []
  },
  [ProjectPermissionSub.AgentVaultSkills]: {
    [ProjectPermissionAgentVaultSkillActions.Create]: []
  }
};

export type AgentVaultAccessBundleSubjectFields = {
  accessBundleId: string;
};

export type AgentVaultServiceSubjectFields = {
  serviceId: string;
};

export type AgentVaultSkillSubjectFields = {
  skillId: string;
};

// The user or machine identity that started the session, null once it is deleted.
export type AgentVaultSessionSubjectFields = {
  actorId: string | null;
};

export type SecretSubjectFields = {
  environment: string;
  secretPath: string;
  secretName?: string;
  secretTags?: string[];
};

export type SecretEventSubjectFields = {
  environment: string;
  secretPath: string;
  secretName?: string;
  secretTags?: string[];
};

export type SecretFolderSubjectFields = {
  environment: string;
  secretPath: string;
};

export type SecretSyncSubjectFields = {
  environment?: string;
  secretPath?: string;
  connectionId?: string;
};

export type PkiSyncSubjectFields = {
  subscriberName?: string;
  name: string;
};

export type DynamicSecretSubjectFields = {
  environment: string;
  secretPath: string;
  metadata?: {
    key: string;
    value: string;
  }[];
};

export type SecretImportSubjectFields = {
  environment: string;
  secretPath: string;
};

export type CommitsSubjectFields = {
  environment: string;
  secretPath: string;
};

export type SecretRotationsSubjectFields = {
  environment?: string;
  secretPath?: string;
  connectionId?: string;
};

export type IdentityManagementSubjectFields = {
  identityId?: string;
  assignableRole?: string;
  assignableSubject?: string;
  assignableAction?: string;
};

export type MemberSubjectFields = {
  userEmail?: string;
  assignableRole?: string;
  assignableSubject?: string;
  assignableAction?: string;
};

export type GroupSubjectFields = {
  groupName?: string;
  assignableRole?: string;
};

export type PkiTemplateSubjectFields = {
  name: string;
  // (dangtony98): consider adding [commonName] as a subject field in the future
};

export type PkiSubscriberSubjectFields = {
  name: string;
  // (dangtony98): consider adding [commonName] as a subject field in the future
};

export type CertificateAuthoritySubjectFields = {
  name: string;
};

export type CertificateSubjectFields = {
  commonName?: string;
  altNames?: string[];
  serialNumber?: string;
  friendlyName?: string;
  status?: string;
  metadata?: { key: string; value: string }[];
};

export type CertificateProfileSubjectFields = {
  slug: string;
};

export type ApplicationSubjectFields = {
  slug: string;
};

export type CertificatePolicySubjectFields = {
  name: string;
};

export type AppConnectionSubjectFields = {
  connectionId: string;
};

export type HoneyTokenSubjectFields = {
  environment: string;
  secretPath: string;
};

export type ProxiedServiceSubjectFields = {
  environment: string;
  secretPath: string;
};

export type ProjectFolderGrantSubjectFields = {
  environment: string;
  secretPath: string;
};

export type ProjectPermissionSet =
  | [
      ProjectPermissionSecretActions,
      ProjectPermissionSub.Secrets | (ForcedSubject<ProjectPermissionSub.Secrets> & SecretSubjectFields)
    ]
  | [
      ProjectPermissionActions,
      (
        | ProjectPermissionSub.SecretFolders
        | (ForcedSubject<ProjectPermissionSub.SecretFolders> & SecretFolderSubjectFields)
      )
    ]
  | [
      ProjectPermissionSecretFolderActions,
      (
        | ProjectPermissionSub.SecretFolders
        | (ForcedSubject<ProjectPermissionSub.SecretFolders> & SecretFolderSubjectFields)
      )
    ]
  | [
      ProjectPermissionDynamicSecretActions,
      (
        | ProjectPermissionSub.DynamicSecrets
        | (ForcedSubject<ProjectPermissionSub.DynamicSecrets> & DynamicSecretSubjectFields)
      )
    ]
  | [
      ProjectPermissionSecretSyncActions,
      ProjectPermissionSub.SecretSyncs | (ForcedSubject<ProjectPermissionSub.SecretSyncs> & SecretSyncSubjectFields)
    ]
  | [ProjectPermissionSecretValidationRuleActions, ProjectPermissionSub.SecretValidationRules]
  | [
      ProjectPermissionPkiSyncActions,
      ProjectPermissionSub.PkiSyncs | (ForcedSubject<ProjectPermissionSub.PkiSyncs> & PkiSyncSubjectFields)
    ]
  | [ProjectPermissionPkiDiscoveryActions, ProjectPermissionSub.PkiDiscovery]
  | [ProjectPermissionPkiCertificateInstallationActions, ProjectPermissionSub.PkiCertificateInstallations]
  | [ProjectPermissionCodeSigningActions, ProjectPermissionSub.CodeSigners]
  | [
      ProjectPermissionActions,
      (
        | ProjectPermissionSub.SecretImports
        | (ForcedSubject<ProjectPermissionSub.SecretImports> & SecretImportSubjectFields)
      )
    ]
  | [ProjectPermissionActions, ProjectPermissionSub.Role]
  | [ProjectPermissionActions, ProjectPermissionSub.Tags]
  | [
      ProjectPermissionMemberActions,
      ProjectPermissionSub.Member | (ForcedSubject<ProjectPermissionSub.Member> & MemberSubjectFields)
    ]
  | [
      ProjectPermissionGroupActions,
      ProjectPermissionSub.Groups | (ForcedSubject<ProjectPermissionSub.Groups> & GroupSubjectFields)
    ]
  | [ProjectPermissionActions, ProjectPermissionSub.Integrations]
  | [ProjectPermissionActions, ProjectPermissionSub.Webhooks]
  | [ProjectPermissionAuditLogsActions, ProjectPermissionSub.AuditLogs]
  | [ProjectPermissionActions, ProjectPermissionSub.Environments]
  | [ProjectPermissionActions, ProjectPermissionSub.IpAllowList]
  | [ProjectPermissionActions, ProjectPermissionSub.Settings]
  | [ProjectPermissionActions, ProjectPermissionSub.ServiceTokens]
  | [ProjectPermissionActions, ProjectPermissionSub.SecretApproval]
  | [
      ProjectPermissionSecretRotationActions,
      (
        | ProjectPermissionSub.SecretRotation
        | (ForcedSubject<ProjectPermissionSub.SecretRotation> & SecretRotationsSubjectFields)
      )
    ]
  | [
      ProjectPermissionIdentityActions,
      ProjectPermissionSub.Identity | (ForcedSubject<ProjectPermissionSub.Identity> & IdentityManagementSubjectFields)
    ]
  | [
      ProjectPermissionCertificateAuthorityActions,
      (
        | ProjectPermissionSub.CertificateAuthorities
        | (ForcedSubject<ProjectPermissionSub.CertificateAuthorities> & CertificateAuthoritySubjectFields)
      )
    ]
  | [
      ProjectPermissionCertificateActions,
      ProjectPermissionSub.Certificates | (ForcedSubject<ProjectPermissionSub.Certificates> & CertificateSubjectFields)
    ]
  | [
      ProjectPermissionPkiTemplateActions,
      (
        | ProjectPermissionSub.CertificateTemplates
        | (ForcedSubject<ProjectPermissionSub.CertificateTemplates> & PkiTemplateSubjectFields)
      )
    ]
  | [
      ProjectPermissionPkiSubscriberActions,
      (
        | ProjectPermissionSub.PkiSubscribers
        | (ForcedSubject<ProjectPermissionSub.PkiSubscribers> & PkiSubscriberSubjectFields)
      )
    ]
  | [ProjectPermissionActions, ProjectPermissionSub.PkiAlerts]
  | [ProjectPermissionActions, ProjectPermissionSub.PkiCollections]
  | [ProjectPermissionActions, ProjectPermissionSub.CertificateInventoryViews]
  | [ProjectPermissionKmipActions, ProjectPermissionSub.Kmip]
  | [ProjectPermissionCmekActions, ProjectPermissionSub.Cmek]
  | [ProjectPermissionActions.Delete, ProjectPermissionSub.Project]
  | [ProjectPermissionActions.Edit, ProjectPermissionSub.Project]
  | [ProjectPermissionActions.Read, ProjectPermissionSub.SecretRollback]
  | [ProjectPermissionActions.Create, ProjectPermissionSub.SecretRollback]
  | [ProjectPermissionActions.Edit, ProjectPermissionSub.Kms]
  | [
      ProjectPermissionCommitsActions,
      ProjectPermissionSub.Commits | (ForcedSubject<ProjectPermissionSub.Commits> & CommitsSubjectFields)
    ]
  | [ProjectPermissionSecretScanningDataSourceActions, ProjectPermissionSub.SecretScanningDataSources]
  | [ProjectPermissionSecretScanningFindingActions, ProjectPermissionSub.SecretScanningFindings]
  | [ProjectPermissionSecretScanningConfigActions, ProjectPermissionSub.SecretScanningConfigs]
  | [
      ProjectPermissionSecretEventActions,
      (
        | ProjectPermissionSub.SecretEventSubscriptions
        | (ForcedSubject<ProjectPermissionSub.SecretEventSubscriptions> & SecretEventSubjectFields)
      )
    ]
  | [
      ProjectPermissionAppConnectionActions,
      (
        | ProjectPermissionSub.AppConnections
        | (ForcedSubject<ProjectPermissionSub.AppConnections> & AppConnectionSubjectFields)
      )
    ]
  | [ProjectPermissionHsmConnectorActions, ProjectPermissionSub.HsmConnectors]
  | [
      ProjectPermissionHoneyTokenActions,
      ProjectPermissionSub.HoneyTokens | (ForcedSubject<ProjectPermissionSub.HoneyTokens> & HoneyTokenSubjectFields)
    ]
  | [
      ProjectPermissionProxiedServiceActions,
      (
        | ProjectPermissionSub.ProxiedServices
        | (ForcedSubject<ProjectPermissionSub.ProxiedServices> & ProxiedServiceSubjectFields)
      )
    ]
  | [
      ProjectPermissionAgentVaultAccessBundleActions,
      (
        | ProjectPermissionSub.AgentVaultAccessBundles
        | (ForcedSubject<ProjectPermissionSub.AgentVaultAccessBundles> & AgentVaultAccessBundleSubjectFields)
      )
    ]
  | [
      ProjectPermissionAgentVaultServiceActions,
      (
        | ProjectPermissionSub.AgentVaultServices
        | (ForcedSubject<ProjectPermissionSub.AgentVaultServices> & AgentVaultServiceSubjectFields)
      )
    ]
  | [
      ProjectPermissionAgentVaultSessionActions,
      (
        | ProjectPermissionSub.AgentVaultSessions
        | (ForcedSubject<ProjectPermissionSub.AgentVaultSessions> & AgentVaultSessionSubjectFields)
      )
    ]
  | [ProjectPermissionAgentVaultProxyActions, ProjectPermissionSub.AgentVaultProxies]
  | [
      ProjectPermissionAgentVaultSkillActions,
      (
        | ProjectPermissionSub.AgentVaultSkills
        | (ForcedSubject<ProjectPermissionSub.AgentVaultSkills> & AgentVaultSkillSubjectFields)
      )
    ]
  | [ProjectPermissionAgentVaultVariableActions, ProjectPermissionSub.AgentVaultVariables]
  | [ProjectPermissionAgentVaultHookActions, ProjectPermissionSub.AgentVaultHooks]
  | [ProjectPermissionAgentVaultDelegationActions, ProjectPermissionSub.AgentVaultDelegations]
  | [
      ProjectPermissionCertificateProfileActions,
      (
        | ProjectPermissionSub.CertificateProfiles
        | (ForcedSubject<ProjectPermissionSub.CertificateProfiles> & CertificateProfileSubjectFields)
      )
    ]
  | [
      ProjectPermissionApplicationActions,
      ProjectPermissionSub.Application | (ForcedSubject<ProjectPermissionSub.Application> & ApplicationSubjectFields)
    ]
  | [
      ProjectPermissionCertificatePolicyActions,
      (
        | ProjectPermissionSub.CertificatePolicies
        | (ForcedSubject<ProjectPermissionSub.CertificatePolicies> & CertificatePolicySubjectFields)
      )
    ]
  | [ProjectPermissionApprovalRequestActions, ProjectPermissionSub.ApprovalRequests]
  | [ProjectPermissionApprovalRequestGrantActions, ProjectPermissionSub.ApprovalRequestGrants]
  | [ProjectPermissionSecretApprovalRequestActions, ProjectPermissionSub.SecretApprovalRequest]
  | [ProjectPermissionInsightsActions, ProjectPermissionSub.Insights]
  | [
      ProjectPermissionProjectFolderGrantActions,
      (
        | ProjectPermissionSub.ProjectFolderGrant
        | (ForcedSubject<ProjectPermissionSub.ProjectFolderGrant> & ProjectFolderGrantSubjectFields)
      )
    ];

const SECRET_PATH_MISSING_SLASH_ERR_MSG = "Invalid Secret Path; it must start with a '/'";
const SECRET_PATH_PERMISSION_OPERATOR_SCHEMA = z
  .union([
    z.string().refine((val) => val.startsWith("/"), SECRET_PATH_MISSING_SLASH_ERR_MSG),
    z
      .object({
        [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ].refine(
          (val) => val.startsWith("/"),
          SECRET_PATH_MISSING_SLASH_ERR_MSG
        ),
        [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ].refine(
          (val) => val.startsWith("/"),
          SECRET_PATH_MISSING_SLASH_ERR_MSG
        ),
        [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN].refine(
          (val) => val.every((el) => el.startsWith("/")),
          SECRET_PATH_MISSING_SLASH_ERR_MSG
        ),
        [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
      })
      .partial()
  ])
  .transform((condition) => canonicalizeSecretPathCondition(condition) as typeof condition);

// akhilmhdh: don't modify this for v2
// if you want to update create a new schema
const SecretConditionV1Schema = z
  .object({
    environment: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ]),
    secretPath: SECRET_PATH_PERMISSION_OPERATOR_SCHEMA
  })
  .partial();

// NOTE: The frontend operator dropdown defaults to showing $EQ, $NEQ, $GLOB, $IN.
// If a condition schema below defines a different set of operators for a field,
// add an explicit case in renderOperatorSelectItems() in the frontend to show only the correct ones:
// frontend/src/pages/project/RoleDetailsBySlugPage/components/PermissionConditionHelpers.tsx
const SecretRotationConditionSchema = z
  .object({
    environment: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    secretPath: SECRET_PATH_PERMISSION_OPERATOR_SCHEMA,
    connectionId: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ])
  })
  .partial();

const DynamicSecretConditionV2Schema = z
  .object({
    environment: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    secretPath: SECRET_PATH_PERMISSION_OPERATOR_SCHEMA,
    metadata: z.object({
      [PermissionConditionOperators.$ELEMENTMATCH]: z
        .object({
          key: z
            .object({
              [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
              [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
              [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
            })
            .partial(),
          value: z
            .object({
              [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
              [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
              [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
            })
            .partial()
        })
        .partial()
    })
  })
  .partial();

const SecretSyncConditionV2Schema = z
  .object({
    environment: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    secretPath: SECRET_PATH_PERMISSION_OPERATOR_SCHEMA,
    connectionId: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ])
  })
  .partial();

const PkiSyncConditionSchema = z
  .object({
    name: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    subscriberName: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ])
  })
  .partial();

const SecretImportConditionSchema = z
  .object({
    environment: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    secretPath: SECRET_PATH_PERMISSION_OPERATOR_SCHEMA
  })
  .partial();

const HoneyTokenConditionSchema = z
  .object({
    environment: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    secretPath: SECRET_PATH_PERMISSION_OPERATOR_SCHEMA
  })
  .partial();

// Stored lowercase, the way Postgres returns ids: CASL compares condition values exactly, so a rule saved with an id in
// capitals would never match the row it names.
// Every id a role names is checked against the project's items on each request that reads the role's reach, so a role
// can't name more than this in one condition (see AGENT_VAULT_MAX_ROLE_RULES for the rules in one role).
export const AGENT_VAULT_MAX_IDS_PER_CONDITION = 1000;

const AGENT_VAULT_ID_SCHEMA = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase());

// Ids only, equal or one of: a role names the bundles, services and skills it covers, never a pattern that could start
// matching one created later. One operator per condition, since $eq and $in together cover only the ids both name.
const AGENT_VAULT_ID_CONDITION_SCHEMA = z.union([
  AGENT_VAULT_ID_SCHEMA,
  z
    .object({
      [PermissionConditionOperators.$EQ]: AGENT_VAULT_ID_SCHEMA,
      [PermissionConditionOperators.$IN]: AGENT_VAULT_ID_SCHEMA.array()
        .min(1)
        .max(
          AGENT_VAULT_MAX_IDS_PER_CONDITION,
          `Name at most ${AGENT_VAULT_MAX_IDS_PER_CONDITION} IDs in one condition`
        )
    })
    .partial()
    .strict()
    .refine((value) => Object.keys(value).length > 0, "Name at least one by ID")
    .refine((value) => Object.keys(value).length < 2, "Name the IDs with $eq or $in, not both")
]);

// The id is required: conditions that name nothing match every id, which is what leaving the conditions out says.
const AgentVaultAccessBundleConditionSchema = z.object({ accessBundleId: AGENT_VAULT_ID_CONDITION_SCHEMA }).strict();

const AgentVaultServiceConditionSchema = z.object({ serviceId: AGENT_VAULT_ID_CONDITION_SCHEMA }).strict();

const AgentVaultSkillConditionSchema = z.object({ skillId: AGENT_VAULT_ID_CONDITION_SCHEMA }).strict();

// Filled in with the caller's user or machine identity id when their permission is built.
export const AGENT_VAULT_SESSION_SELF = "{{identity.id}}";

// The actions that act on a session someone already started, the only ones a condition on who started it can limit.
export const AGENT_VAULT_SESSION_ACTOR_ACTIONS: string[] = [
  ProjectPermissionAgentVaultSessionActions.Read,
  ProjectPermissionAgentVaultSessionActions.Edit,
  ProjectPermissionAgentVaultSessionActions.Revoke
];

// A rule names whose sessions it covers only relative to the caller: their own ($eq) or everyone else's ($ne). The
// services decide a check by asking about the caller's session and one other actor's, which is exact only while nothing
// else can be named here.
const AgentVaultSessionConditionSchema = z
  .object({
    actorId: z.union([
      z.literal(AGENT_VAULT_SESSION_SELF),
      z.object({ [PermissionConditionOperators.$EQ]: z.literal(AGENT_VAULT_SESSION_SELF) }).strict(),
      z.object({ [PermissionConditionOperators.$NEQ]: z.literal(AGENT_VAULT_SESSION_SELF) }).strict()
    ])
  })
  .strict();

const ProxiedServiceConditionSchema = z
  .object({
    environment: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    secretPath: SECRET_PATH_PERMISSION_OPERATOR_SCHEMA
  })
  .partial();

const ProjectFolderGrantConditionSchema = z
  .object({
    environment: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    secretPath: SECRET_PATH_PERMISSION_OPERATOR_SCHEMA
  })
  .partial();

const CommitsConditionSchema = z
  .object({
    environment: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    secretPath: SECRET_PATH_PERMISSION_OPERATOR_SCHEMA
  })
  .partial();

const SecretConditionV2Schema = z
  .object({
    environment: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    secretPath: SECRET_PATH_PERMISSION_OPERATOR_SCHEMA,
    secretName: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    secretTags: z
      .object({
        [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
        [PermissionConditionOperators.$ALL]: PermissionConditionSchema[PermissionConditionOperators.$ALL]
      })
      .partial(),
    eventType: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ])
  })
  .partial();

type SubjectValidationConfig = {
  allowedSubjects?: Set<string>;
  forbiddenSubjects?: Set<string>;
  globPattern?: string;
};

const validateAssignableActionFormat = (value: string, config: SubjectValidationConfig | null): string | null => {
  const colonIndex = value.indexOf(":");
  if (colonIndex === -1 || colonIndex === 0 || colonIndex === value.length - 1) {
    return "Must follow format {subject}:{action} (e.g., secrets:describeSecret)";
  }
  const subject = value.slice(0, colonIndex).trim();
  const action = value.slice(colonIndex + 1).trim();
  if (!subject || !action) {
    return "Must follow format {subject}:{action} (e.g., secrets:describeSecret)";
  }
  if (config?.forbiddenSubjects?.has(subject)) {
    return `Subject "${subject}" is forbidden by the assignable subject condition`;
  }
  if (config?.allowedSubjects && !config.allowedSubjects.has(subject)) {
    return `Subject "${subject}" is not in the assignable subject list`;
  }
  if (config?.globPattern && !picomatch.isMatch(subject, config.globPattern)) {
    return `Subject "${subject}" does not match the assignable subject pattern "${config.globPattern}"`;
  }
  return null;
};

const extractConditionValues = (value: string | Record<string, unknown> | undefined): string[] => {
  if (value == null) return [];
  if (typeof value === "string") return [value.trim()].filter(Boolean);
  if (typeof value !== "object") return [];
  const eq = value[PermissionConditionOperators.$EQ];
  if (typeof eq === "string") return [eq.trim()].filter(Boolean);
  const ne = value[PermissionConditionOperators.$NEQ];
  if (typeof ne === "string") return [ne.trim()].filter(Boolean);
  const inVal = value[PermissionConditionOperators.$IN];
  if (Array.isArray(inVal))
    return inVal
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter(Boolean);
  const glob = value[PermissionConditionOperators.$GLOB];
  if (typeof glob === "string") return [glob.trim()].filter(Boolean);
  return [];
};

const refineSubjectActionConditions = (
  conditions: {
    assignableAction?: string | Record<string, unknown> | undefined;
    assignableSubject?: string | Record<string, unknown> | undefined;
  },
  ctx: z.RefinementCtx
) => {
  const actionValues = extractConditionValues(conditions.assignableAction);
  if (actionValues.length === 0) return;

  let subjectConfig: SubjectValidationConfig | null = null;
  const subjectVal = conditions.assignableSubject;

  if (typeof subjectVal === "string") {
    const trimmed = subjectVal.trim();
    if (trimmed) subjectConfig = { allowedSubjects: new Set([trimmed]) };
  } else if (subjectVal != null) {
    const { $eq, $in, $ne, $glob } = subjectVal;
    if ($eq != null || $in != null) {
      const values = extractConditionValues(subjectVal);
      if (values.length > 0) subjectConfig = { allowedSubjects: new Set(values) };
    } else if ($ne != null) {
      const values = extractConditionValues(subjectVal);
      if (values.length > 0) subjectConfig = { forbiddenSubjects: new Set(values) };
    } else if (typeof $glob === "string" && $glob.trim()) {
      subjectConfig = { globPattern: $glob.trim() };
    }
  }

  const error = actionValues.map((v) => validateAssignableActionFormat(v, subjectConfig)).find((e) => e !== null);
  if (error) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: error,
      path: ["assignableAction"]
    });
  }
};

const MemberConditionSchema = z
  .object({
    userEmail: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    assignableRole: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ]),
    assignableSubject: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    assignableAction: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ])
  })
  .partial()
  .superRefine(refineSubjectActionConditions);

const IdentityManagementConditionSchema = z
  .object({
    identityId: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ]),
    assignableRole: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ]),
    assignableSubject: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    assignableAction: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ])
  })
  .partial()
  .superRefine(refineSubjectActionConditions);

const GroupConditionSchema = z
  .object({
    groupName: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    assignableRole: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ])
  })
  .partial();

const PkiSubscriberConditionSchema = z
  .object({
    name: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ])
  })
  .partial();

const PkiTemplateConditionSchema = z
  .object({
    name: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ])
  })
  .partial();

const CertificatePolicyConditionSchema = z
  .object({
    name: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ])
  })
  .partial();

const AppConnectionConditionSchema = z
  .object({
    connectionId: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
        })
        .partial()
    ])
  })
  .partial();

const CertificateAuthorityConditionSchema = z
  .object({
    name: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ])
  })
  .partial();

const CertificateConditionSchema = z
  .object({
    commonName: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    altNames: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    serialNumber: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    friendlyName: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    status: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ]),
    metadata: z.object({
      [PermissionConditionOperators.$ELEMENTMATCH]: z
        .object({
          key: z
            .object({
              [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
              [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
            })
            .partial(),
          value: z
            .object({
              [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
              [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN]
            })
            .partial()
        })
        .partial()
    })
  })
  .partial();

const CertificateProfileConditionSchema = z
  .object({
    slug: z.union([
      z.string(),
      z
        .object({
          [PermissionConditionOperators.$EQ]: PermissionConditionSchema[PermissionConditionOperators.$EQ],
          [PermissionConditionOperators.$NEQ]: PermissionConditionSchema[PermissionConditionOperators.$NEQ],
          [PermissionConditionOperators.$IN]: PermissionConditionSchema[PermissionConditionOperators.$IN],
          [PermissionConditionOperators.$GLOB]: PermissionConditionSchema[PermissionConditionOperators.$GLOB]
        })
        .partial()
    ])
  })
  .partial();

const GeneralPermissionSchema = [
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretApproval).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretRollback).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_ENUM([ProjectPermissionActions.Read, ProjectPermissionActions.Create]).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Member).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_ENUM(Object.values(ProjectPermissionMemberActions) as [string, ...string[]]).describe(
      "Describe what action an entity can take."
    ),
    conditions: MemberConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Groups).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_ENUM(Object.values(ProjectPermissionGroupActions) as [string, ...string[]]).describe(
      "Describe what action an entity can take."
    ),
    conditions: GroupConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Role).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Integrations).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Webhooks).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.ServiceTokens).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Settings).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretValidationRules).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionSecretValidationRuleActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Environments).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Tags).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.AuditLogs).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionAuditLogsActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Insights).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionInsightsActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.IpAllowList).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.PkiAlerts).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.PkiCollections).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z
      .literal(ProjectPermissionSub.CertificateInventoryViews)
      .describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.PkiDiscovery).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionPkiDiscoveryActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z
      .literal(ProjectPermissionSub.PkiCertificateInstallations)
      .describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionPkiCertificateInstallationActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.CodeSigners).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionCodeSigningActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Project).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_ENUM([ProjectPermissionActions.Edit, ProjectPermissionActions.Delete]).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Kms).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_ENUM([ProjectPermissionActions.Edit]).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Cmek).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionCmekActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Kmip).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionKmipActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Commits).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionCommitsActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: CommitsConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z
      .literal(ProjectPermissionSub.SecretScanningDataSources)
      .describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionSecretScanningDataSourceActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretScanningFindings).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionSecretScanningFindingActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretScanningConfigs).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionSecretScanningConfigActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.AppConnections).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionAppConnectionActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: AppConnectionConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.HsmConnectors).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionHsmConnectorActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.HoneyTokens).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionHoneyTokenActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: HoneyTokenConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.ProxiedServices).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionProxiedServiceActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: ProxiedServiceConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z
      .literal(ProjectPermissionSub.AgentVaultAccessBundles)
      .describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionAgentVaultAccessBundleActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: AgentVaultAccessBundleConditionSchema.describe(
      "When specified, only the access bundles with these IDs are covered."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.AgentVaultServices).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionAgentVaultServiceActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: AgentVaultServiceConditionSchema.describe(
      "When specified, only the services with these IDs are covered."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.AgentVaultSessions).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionAgentVaultSessionActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: AgentVaultSessionConditionSchema.describe(
      `When specified, only the sessions the caller started (actorId: { $eq: "${AGENT_VAULT_SESSION_SELF}" }) or only everyone else's ($ne) are covered.`
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.AgentVaultProxies).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionAgentVaultProxyActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.AgentVaultSkills).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionAgentVaultSkillActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: AgentVaultSkillConditionSchema.describe(
      "When specified, only the skills with these IDs are covered."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.AgentVaultVariables).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionAgentVaultVariableActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.AgentVaultHooks).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionAgentVaultHookActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.AgentVaultDelegations).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionAgentVaultDelegationActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.ApprovalRequests).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionApprovalRequestActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.ApprovalRequestGrants).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionApprovalRequestGrantActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretApprovalRequest).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionSecretApprovalRequestActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.ProjectFolderGrant).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionProjectFolderGrantActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: ProjectFolderGrantConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  })
];

// Do not update this schema anymore, as it's kept purely for backwards compatibility. Update V2 schema only.
export const ProjectPermissionV1Schema = z.discriminatedUnion("subject", [
  z.object({
    subject: z.literal(ProjectPermissionSub.Secrets).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: SecretConditionV1Schema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretFolders).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_ENUM([ProjectPermissionActions.Read]).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Identity).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretRotation).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    )
  }),
  ...GeneralPermissionSchema
]);

// DEPRECATED, tolerated write vocabulary for removed products (SSH, Agent Sentinel).
//
// The products were removed in ENG-5432, but permission JSON stored in customer
// databases (custom roles, user/identity additional privileges, project templates)
// and enumerated in API/Terraform configs can still carry these subjects. This
// schema validates every permission write, so rejecting them would 422 any
// read-modify-write client that round-trips a stale rule (e.g. the Terraform
// project-template resource re-sends server-read roles on unrelated edits).
//
// These entries accept the historical vocabulary and grant nothing: no enforcement
// code checks these subjects anymore, so matching CASL rules are inert. Do not add
// new consumers. Remove this block together with a data migration that scrubs the
// subjects from stored permission JSON in a future breaking release.
const DeprecatedRemovedSubjectActionSchema = z
  .union([z.string().trim().min(1).max(64), z.string().trim().min(1).max(64).array().min(1)])
  .transform((el) => (typeof el === "string" ? [el] : el));

const buildDeprecatedRemovedSubjectSchema = <T extends string>(subject: T) =>
  z.object({
    subject: z
      .literal(subject)
      .describe("DEPRECATED. The entity belonged to a removed product; accepted for backwards compatibility."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: DeprecatedRemovedSubjectActionSchema.describe(
      "DEPRECATED. Accepted for backwards compatibility; grants nothing."
    ),
    conditions: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("DEPRECATED. Accepted for backwards compatibility; ignored.")
  });

export const ProjectPermissionV2Schema = z.discriminatedUnion("subject", [
  z.object({
    subject: z.literal(ProjectPermissionSub.Secrets).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionSecretActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: SecretConditionV2Schema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretFolders).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    // manage-access is deliberately not writable here: it can only be obtained through the
    // folder access flow (built-in admin role and the full-access folder tier)
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: SecretConditionV1Schema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretImports).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: SecretImportConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.DynamicSecrets).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionDynamicSecretActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: DynamicSecretConditionV2Schema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Identity).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_ENUM(Object.values(ProjectPermissionIdentityActions) as [string, ...string[]]).describe(
      "Describe what action an entity can take."
    ),
    conditions: IdentityManagementConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.PkiSubscribers).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionPkiSubscriberActions).describe(
      "Describe what action an entity can take."
    ),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    conditions: PkiSubscriberConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.CertificateTemplates).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionPkiTemplateActions).describe(
      "Describe what action an entity can take."
    ),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    conditions: PkiTemplateConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretRotation).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionSecretRotationActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: SecretRotationConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.SecretSyncs).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionSecretSyncActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: SecretSyncConditionV2Schema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.PkiSyncs).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionPkiSyncActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: PkiSyncConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z
      .literal(ProjectPermissionSub.SecretEventSubscriptions)
      .describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionSecretEventActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: SecretSyncConditionV2Schema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.CertificateProfiles).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionCertificateProfileActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: CertificateProfileConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.CertificatePolicies).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionCertificatePolicyActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: CertificatePolicyConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Application).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionApplicationActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.CertificateAuthorities).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionCertificateAuthorityActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: CertificateAuthorityConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(ProjectPermissionSub.Certificates).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(ProjectPermissionCertificateActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: CertificateConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  // DEPRECATED removed-product subjects, accepted but inert (see comment on
  // buildDeprecatedRemovedSubjectSchema above).
  buildDeprecatedRemovedSubjectSchema("ssh-certificate-authorities"),
  buildDeprecatedRemovedSubjectSchema("ssh-certificates"),
  buildDeprecatedRemovedSubjectSchema("ssh-certificate-templates"),
  buildDeprecatedRemovedSubjectSchema("ssh-hosts"),
  buildDeprecatedRemovedSubjectSchema("ssh-host-groups"),
  buildDeprecatedRemovedSubjectSchema("mcp-endpoints"),
  buildDeprecatedRemovedSubjectSchema("mcp-servers"),
  buildDeprecatedRemovedSubjectSchema("mcp-activity-logs"),
  ...GeneralPermissionSchema
]);

export type TProjectPermissionV2Schema = z.infer<typeof ProjectPermissionV2Schema>;

export const buildServiceTokenProjectPermission = (
  scopes: Array<{ secretPath: string; environment: string }>,
  permission: string[],
  options: { useLegacyRead?: boolean } = {}
) => {
  const { useLegacyRead = true } = options;
  const canWrite = permission.includes("write");
  const canRead = permission.includes("read");
  const { can, build } = new AbilityBuilder<MongoAbility<ProjectPermissionSet>>(createMongoAbility);
  scopes.forEach(({ secretPath, environment }) => {
    [ProjectPermissionSub.Secrets, ProjectPermissionSub.SecretImports, ProjectPermissionSub.SecretFolders].forEach(
      (subject) => {
        if (canWrite) {
          can(ProjectPermissionActions.Edit, subject, {
            // @ts-expect-error type
            secretPath: { $glob: secretPath },
            environment
          });
          can(ProjectPermissionActions.Create, subject, {
            // @ts-expect-error type
            secretPath: { $glob: secretPath },
            environment
          });
          can(ProjectPermissionActions.Delete, subject, {
            // @ts-expect-error type
            secretPath: { $glob: secretPath },
            environment
          });
        }
        // Folder read is implied-for-all, so it isn't granted explicitly for read-scoped tokens.
        if (canRead && subject !== ProjectPermissionSub.SecretFolders) {
          if (!useLegacyRead && subject === ProjectPermissionSub.Secrets) {
            can(ProjectPermissionSecretActions.ReadValue, subject, {
              // CASL's per-action condition schema doesn't expose $glob, but the conditionsMatcher
              // resolves it at runtime; same pattern is used in the legacy branch.
              // @ts-expect-error see above
              secretPath: { $glob: secretPath },
              environment
            });
            can(ProjectPermissionSecretActions.DescribeSecret, subject, {
              // @ts-expect-error see the ReadValue grant above
              secretPath: { $glob: secretPath },
              environment
            });
          } else {
            can(ProjectPermissionActions.Read, subject, {
              // @ts-expect-error type
              secretPath: { $glob: secretPath },
              environment
            });
          }
        }
      }
    );
  });

  return build({ conditionsMatcher });
};

/* eslint-disable */

/**
 * Extracts and formats permissions from a CASL Ability object or a raw permission set.
 * @param ability
 * @returns
 */
const extractPermissions = (ability: any) =>
  ability.A.map((permission: any) => `${permission.action}_${permission.subject}`);

/**
 * Compares two sets of permissions to determine if the first set is at least as privileged as the second set.
 * The function checks if all permissions in the second set are contained within the first set and if the first set has equal or more permissions.
 *
 */
export const isAtLeastAsPrivilegedWorkspace = (
  permissions1: MongoAbility<ProjectPermissionSet> | ProjectPermissionSet,
  permissions2: MongoAbility<ProjectPermissionSet> | ProjectPermissionSet
) => {
  const set1 = new Set(extractPermissions(permissions1));
  const set2 = new Set(extractPermissions(permissions2));

  // eslint-disable-next-line
  for (const perm of set2) {
    if (!set1.has(perm)) {
      return false;
    }
  }

  return set1.size >= set2.size;
};
/* eslint-enable */

export const backfillPermissionV1SchemaToV2Schema = (
  data: z.infer<typeof ProjectPermissionV1Schema>[],
  dontRemoveReadFolderPermission?: boolean
) => {
  let formattedData = UnpackedPermissionSchema.array().parse(data);
  const secretSubjects = formattedData.filter((el) => el.subject === ProjectPermissionSub.Secrets);

  // this means the folder permission as readonly is set
  const hasReadOnlyFolder = formattedData.filter((el) => el.subject === ProjectPermissionSub.SecretFolders);
  const secretImportPolicies = secretSubjects.map(({ subject, ...el }) => ({
    ...el,
    subject: ProjectPermissionSub.SecretImports as const
  }));

  const secretPolicies = secretSubjects.map(({ subject, ...el }) => ({
    subject: ProjectPermissionSub.Secrets as const,
    ...el,
    action:
      el.action.includes(ProjectPermissionActions.Read) && !el.action.includes(ProjectPermissionSecretActions.ReadValue)
        ? el.action.concat(ProjectPermissionSecretActions.ReadValue)
        : el.action
  }));

  const secretFolderPolicies = secretSubjects

    .map(({ subject, ...el }) => ({
      ...el,
      // read permission is not needed anymore
      action: el.action.filter((caslAction) => caslAction !== ProjectPermissionActions.Read),
      subject: ProjectPermissionSub.SecretFolders
    }))
    .filter((el) => el.action?.length > 0);

  const dynamicSecretPolicies = secretSubjects.map(({ subject, ...el }) => {
    const action = el.action.map((e) => {
      switch (e) {
        case ProjectPermissionActions.Edit:
          return ProjectPermissionDynamicSecretActions.EditRootCredential;
        case ProjectPermissionActions.Create:
          return ProjectPermissionDynamicSecretActions.CreateRootCredential;
        case ProjectPermissionActions.Delete:
          return ProjectPermissionDynamicSecretActions.DeleteRootCredential;
        case ProjectPermissionActions.Read:
          return ProjectPermissionDynamicSecretActions.ReadRootCredential;
        default:
          return ProjectPermissionDynamicSecretActions.ReadRootCredential;
      }
    });

    return {
      ...el,
      action: el.action.includes(ProjectPermissionActions.Edit)
        ? [...action, ProjectPermissionDynamicSecretActions.Lease]
        : action,
      subject: ProjectPermissionSub.DynamicSecrets
    };
  });

  if (!dontRemoveReadFolderPermission) {
    formattedData = formattedData.filter((i) => i.subject !== ProjectPermissionSub.SecretFolders);
  }

  return formattedData.concat(
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore-error this is valid ts
    secretImportPolicies,
    secretPolicies,
    dynamicSecretPolicies,
    hasReadOnlyFolder.length ? [] : secretFolderPolicies
  );
};
