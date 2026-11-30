import { ForcedSubject, MongoAbility } from "@casl/ability";

export enum ProjectPermissionActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

export enum ProjectPermissionCertificateActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  List = "list",
  ReadPrivateKey = "read-private-key",
  Import = "import"
}

export enum ProjectPermissionSecretActions {
  DescribeAndReadValue = "read",
  DescribeSecret = "describeSecret",
  ReadValue = "readValue",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  Subscribe = "subscribe"
}

export enum ProjectPermissionDynamicSecretActions {
  ReadRootCredential = "read-root-credential",
  CreateRootCredential = "create-root-credential",
  EditRootCredential = "edit-root-credential",
  DeleteRootCredential = "delete-root-credential",
  Lease = "lease"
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

export enum ProjectPermissionKmipActions {
  CreateClients = "create-clients",
  UpdateClients = "update-clients",
  DeleteClients = "delete-clients",
  ReadClients = "read-clients",
  GenerateClientCertificates = "generate-client-certificates"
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
  List = "list",
  SyncCertificates = "sync-certificates",
  ImportCertificates = "import-certificates",
  RemoveCertificates = "remove-certificates",
  SetPostSyncCommand = "set-post-sync-command",
  SetTargetHost = "set-target-host",
  SetHealthCheckCommand = "set-health-check-command"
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

export enum ProjectPermissionPkiSubscriberActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  IssueCert = "issue-cert",
  ListCerts = "list-certs"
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

export enum ProjectPermissionCertificateAuthorityActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  List = "list",
  IssueCACertificate = "issue-ca-certificate",
  SignIntermediate = "sign-intermediate"
}

export enum ProjectPermissionCertificateProfileActions {
  Read = "read",
  List = "list",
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

export enum ProjectPermissionSecretRotationActions {
  Read = "read",
  ReadGeneratedCredentials = "read-generated-credentials",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  RotateSecrets = "rotate-secrets"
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
  SubscribeToDeletionEvents = "subscribe-to-deletion-events",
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

export enum PermissionConditionOperators {
  $IN = "$in",
  $ALL = "$all",
  $REGEX = "$regex",
  $EQ = "$eq",
  $NEQ = "$ne",
  $GLOB = "$glob",
  $ELEMENTMATCH = "$elemMatch"
}

export enum ProjectPermissionCommitsActions {
  Read = "read",
  PerformRollback = "perform-rollback"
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

// Use lets a session start from the bundle, with every service and skill in it; Read only shows it.
export enum ProjectPermissionAgentVaultAccessBundleActions {
  Read = "read",
  Use = "use",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

// Use puts the skill in a session; Read only shows it.
export enum ProjectPermissionAgentVaultSkillActions {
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

// Use lets a session reach the service; Read only shows it.
export enum ProjectPermissionAgentVaultServiceActions {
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

// A delegation sets which users a machine identity may start sessions on behalf of. Both actions also take the same
// action on that machine identity.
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
  IssueToken = "issue-token",
  Revoke = "revoke"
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

export enum ProjectPermissionSecretFolderActions {
  ManageAccess = "manage-access"
}

export type MemberManagementSubjectFields = {
  userEmail?: string;
  assignableRole?: string;
  assignableSubject?: string;
  assignableAction?: string;
};

export type IdentityManagementSubjectFields = {
  identityId?: string;
  assignableRole?: string;
  assignableSubject?: string;
  assignableAction?: string;
};

export type AppConnectionSubjectFields = {
  connectionId: string;
};

export type ConditionalProjectPermissionSubject =
  | ProjectPermissionSub.SecretSyncs
  | ProjectPermissionSub.PkiSyncs
  | ProjectPermissionSub.Secrets
  | ProjectPermissionSub.DynamicSecrets
  | ProjectPermissionSub.Identity
  | ProjectPermissionSub.PkiSubscribers
  | ProjectPermissionSub.CertificateTemplates
  | ProjectPermissionSub.CertificateAuthorities
  | ProjectPermissionSub.Certificates
  | ProjectPermissionSub.CertificateProfiles
  | ProjectPermissionSub.CertificatePolicies
  | ProjectPermissionSub.SecretFolders
  | ProjectPermissionSub.SecretImports
  | ProjectPermissionSub.SecretRotation
  | ProjectPermissionSub.SecretEventSubscriptions
  | ProjectPermissionSub.AppConnections
  | ProjectPermissionSub.Member
  | ProjectPermissionSub.Groups
  | ProjectPermissionSub.Commits
  | ProjectPermissionSub.HoneyTokens
  | ProjectPermissionSub.ProxiedServices
  | ProjectPermissionSub.ProjectFolderGrant;

export const formatedConditionsOperatorNames: { [K in PermissionConditionOperators]: string } = {
  [PermissionConditionOperators.$EQ]: "equal to",
  [PermissionConditionOperators.$IN]: "in",
  [PermissionConditionOperators.$ALL]: "contains all",
  [PermissionConditionOperators.$NEQ]: "not equal to",
  [PermissionConditionOperators.$GLOB]: "matches glob pattern",
  [PermissionConditionOperators.$REGEX]: "matches regex pattern",
  [PermissionConditionOperators.$ELEMENTMATCH]: "element matches"
};

export type TPermissionConditionOperators = {
  [PermissionConditionOperators.$IN]: string[];
  [PermissionConditionOperators.$ALL]: string[];
  [PermissionConditionOperators.$EQ]: string;
  [PermissionConditionOperators.$NEQ]: string;
  [PermissionConditionOperators.$REGEX]: string;
  [PermissionConditionOperators.$GLOB]: string;
  [PermissionConditionOperators.$ELEMENTMATCH]: Record<
    string,
    Partial<TPermissionConditionOperators>
  >;
};

export type TPermissionCondition = Record<
  string,
  | string
  | {
      $in: string[];
      $all: string[];
      $regex: string;
      $eq: string;
      $ne: string;
      $glob: string;
      $elemMatch: Partial<TPermissionCondition>;
    }
>;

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
  Identity = "identity",
  CertificateAuthorities = "certificate-authorities",
  Certificates = "certificates",
  CertificateTemplates = "certificate-templates",
  PkiAlerts = "pki-alerts",
  PkiCollections = "pki-collections",
  CertificateInventoryViews = "certificate-inventory-views",
  PkiSubscribers = "pki-subscribers",
  CertificateProfiles = "certificate-profiles",
  CertificatePolicies = "certificate-policies",
  Application = "certificate-application",
  Kms = "kms",
  Cmek = "cmek",
  SecretSyncs = "secret-syncs",
  SecretValidationRules = "secret-validation-rules",
  PkiSyncs = "pki-syncs",
  PkiDiscovery = "pki-discovery",
  PkiCertificateInstallations = "pki-certificate-installations",
  CodeSigners = "code-signers",
  Kmip = "kmip",
  Commits = "commits",
  SecretScanningDataSources = "secret-scanning-data-sources",
  SecretScanningFindings = "secret-scanning-findings",
  SecretScanningConfigs = "secret-scanning-configs",
  SecretEventSubscriptions = "secret-event-subscriptions",
  AppConnections = "app-connections",
  HsmConnectors = "hsm-connectors",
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
  ApprovalRequests = "approval-requests",
  ApprovalRequestGrants = "approval-request-grants",
  ProjectFolderGrant = "project-folder-grant",
  Insights = "insights"
}

export type AgentVaultAccessBundleSubjectFields = {
  accessBundleId: string;
};

export type AgentVaultServiceSubjectFields = {
  serviceId: string;
};

// The user or machine identity that started the session, null once it is deleted.
export type AgentVaultSessionSubjectFields = {
  actorId: string | null;
};

export type AgentVaultSkillSubjectFields = {
  skillId: string;
};

export type SecretSubjectFields = {
  environment: string;
  secretPath: string;
  secretName: string;
  secretTags: string[];
};

export type SecretEventSubjectFields = {
  environment: string;
  secretPath: string;
  secretName: string;
  secretTags: string[];
  action: string;
};

export type SecretFolderSubjectFields = {
  environment: string;
  secretPath: string;
};

export type DynamicSecretSubjectFields = {
  environment: string;
  secretPath: string;
  metadata?: (string | { key: string; value: string })[];
};

export type SecretImportSubjectFields = {
  environment: string;
  secretPath: string;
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

export type SecretSyncSubjectFields = {
  environment?: string;
  secretPath?: string;
  connectionId?: string;
};

export type PkiSyncSubjectFields = {
  subscriberName: string;
  name: string;
};

export type CertificateAuthoritySubjectFields = {
  name: string;
};

export type CertificateSubjectFields = {
  commonName?: string;
  altNames?: string[];
  serialNumber?: string;
  metadata?: { key: string; value: string }[];
};

export type CertificateProfileSubjectFields = {
  slug: string;
};

export type SecretRotationSubjectFields = {
  environment: string;
  secretPath: string;
  connectionId?: string;
};

export type PkiSubscriberSubjectFields = {
  name: string;
};

export type PkiTemplateSubjectFields = {
  name: string;
  // (dangtony98): consider adding [commonName] as a subject field in the future
};

export type CertificatePolicySubjectFields = {
  name: string;
};

export type ProjectPermissionSet =
  | [
      ProjectPermissionSecretActions,
      (
        | ProjectPermissionSub.Secrets
        | (ForcedSubject<ProjectPermissionSub.Secrets> & SecretSubjectFields)
      )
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
      (
        | ProjectPermissionSub.SecretSyncs
        | (ForcedSubject<ProjectPermissionSub.SecretSyncs> & SecretSyncSubjectFields)
      )
    ]
  | [
      ProjectPermissionPkiSyncActions,
      (
        | ProjectPermissionSub.PkiSyncs
        | (ForcedSubject<ProjectPermissionSub.PkiSyncs> & PkiSyncSubjectFields)
      )
    ]
  | [
      ProjectPermissionActions,
      (
        | ProjectPermissionSub.SecretImports
        | (ForcedSubject<ProjectPermissionSub.SecretImports> & SecretImportSubjectFields)
      )
    ]
  | [
      ProjectPermissionSecretRotationActions,
      (
        | ProjectPermissionSub.SecretRotation
        | (ForcedSubject<ProjectPermissionSub.SecretRotation> & SecretRotationSubjectFields)
      )
    ]
  | [ProjectPermissionActions, ProjectPermissionSub.Role]
  | [ProjectPermissionActions, ProjectPermissionSub.Tags]
  | [
      ProjectPermissionMemberActions,
      (
        | ProjectPermissionSub.Member
        | (ForcedSubject<ProjectPermissionSub.Member> & MemberManagementSubjectFields)
      )
    ]
  | [ProjectPermissionActions, ProjectPermissionSub.Groups]
  | [ProjectPermissionActions, ProjectPermissionSub.Integrations]
  | [ProjectPermissionActions, ProjectPermissionSub.Webhooks]
  | [ProjectPermissionAuditLogsActions, ProjectPermissionSub.AuditLogs]
  | [ProjectPermissionActions, ProjectPermissionSub.Environments]
  | [ProjectPermissionActions, ProjectPermissionSub.IpAllowList]
  | [ProjectPermissionActions, ProjectPermissionSub.Settings]
  | [ProjectPermissionSecretValidationRuleActions, ProjectPermissionSub.SecretValidationRules]
  | [ProjectPermissionActions, ProjectPermissionSub.ServiceTokens]
  | [ProjectPermissionActions, ProjectPermissionSub.SecretApproval]
  | [
      ProjectPermissionIdentityActions,
      (
        | ProjectPermissionSub.Identity
        | (ForcedSubject<ProjectPermissionSub.Identity> & IdentityManagementSubjectFields)
      )
    ]
  | [
      ProjectPermissionCertificateAuthorityActions,
      (
        | ProjectPermissionSub.CertificateAuthorities
        | (ForcedSubject<ProjectPermissionSub.CertificateAuthorities> &
            CertificateAuthoritySubjectFields)
      )
    ]
  | [
      ProjectPermissionCertificateActions,
      (
        | ProjectPermissionSub.Certificates
        | (ForcedSubject<ProjectPermissionSub.Certificates> & CertificateSubjectFields)
      )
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
  | [
      ProjectPermissionCertificateProfileActions,
      (
        | ProjectPermissionSub.CertificateProfiles
        | (ForcedSubject<ProjectPermissionSub.CertificateProfiles> &
            CertificateProfileSubjectFields)
      )
    ]
  | [
      ProjectPermissionCertificatePolicyActions,
      (
        | ProjectPermissionSub.CertificatePolicies
        | (ForcedSubject<ProjectPermissionSub.CertificatePolicies> & CertificatePolicySubjectFields)
      )
    ]
  | [ProjectPermissionApplicationActions, ProjectPermissionSub.Application]
  | [ProjectPermissionActions, ProjectPermissionSub.PkiAlerts]
  | [ProjectPermissionActions, ProjectPermissionSub.PkiCollections]
  | [ProjectPermissionActions, ProjectPermissionSub.CertificateInventoryViews]
  | [ProjectPermissionPkiDiscoveryActions, ProjectPermissionSub.PkiDiscovery]
  | [
      ProjectPermissionPkiCertificateInstallationActions,
      ProjectPermissionSub.PkiCertificateInstallations
    ]
  | [ProjectPermissionCodeSigningActions, ProjectPermissionSub.CodeSigners]
  | [ProjectPermissionActions.Delete, ProjectPermissionSub.Project]
  | [ProjectPermissionActions.Edit, ProjectPermissionSub.Project]
  | [ProjectPermissionActions.Read, ProjectPermissionSub.SecretRollback]
  | [ProjectPermissionActions.Create, ProjectPermissionSub.SecretRollback]
  | [ProjectPermissionCmekActions, ProjectPermissionSub.Cmek]
  | [ProjectPermissionActions.Edit, ProjectPermissionSub.Kms]
  | [ProjectPermissionKmipActions, ProjectPermissionSub.Kmip]
  | [ProjectPermissionCommitsActions, ProjectPermissionSub.Commits]
  | [
      ProjectPermissionSecretScanningDataSourceActions,
      ProjectPermissionSub.SecretScanningDataSources
    ]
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
  | [ProjectPermissionApprovalRequestActions, ProjectPermissionSub.ApprovalRequests]
  | [ProjectPermissionApprovalRequestGrantActions, ProjectPermissionSub.ApprovalRequestGrants]
  | [ProjectPermissionSecretApprovalRequestActions, ProjectPermissionSub.SecretApprovalRequest]
  | [ProjectPermissionInsightsActions, ProjectPermissionSub.Insights]
  | [
      ProjectPermissionHoneyTokenActions,
      (
        | ProjectPermissionSub.HoneyTokens
        | (ForcedSubject<ProjectPermissionSub.HoneyTokens> & HoneyTokenSubjectFields)
      )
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
        | (ForcedSubject<ProjectPermissionSub.AgentVaultAccessBundles> &
            AgentVaultAccessBundleSubjectFields)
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
  | [
      ProjectPermissionAgentVaultServiceActions,
      (
        | ProjectPermissionSub.AgentVaultServices
        | (ForcedSubject<ProjectPermissionSub.AgentVaultServices> & AgentVaultServiceSubjectFields)
      )
    ]
  | [ProjectPermissionAgentVaultVariableActions, ProjectPermissionSub.AgentVaultVariables]
  | [ProjectPermissionAgentVaultHookActions, ProjectPermissionSub.AgentVaultHooks]
  | [ProjectPermissionAgentVaultDelegationActions, ProjectPermissionSub.AgentVaultDelegations]
  | [
      ProjectPermissionProjectFolderGrantActions,
      (
        | ProjectPermissionSub.ProjectFolderGrant
        | (ForcedSubject<ProjectPermissionSub.ProjectFolderGrant> & ProjectFolderGrantSubjectFields)
      )
    ];

export type TProjectPermission = MongoAbility<ProjectPermissionSet>;
