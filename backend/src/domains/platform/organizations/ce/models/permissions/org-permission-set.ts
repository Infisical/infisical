import { AbilityBuilder, createMongoAbility, ForcedSubject, MongoAbility } from "@casl/ability";
import { z } from "zod";

import { PermissionConditionOperators } from "@app/lib/casl";
import {
  CASL_ACTION_SCHEMA_ENUM,
  CASL_ACTION_SCHEMA_NATIVE_ENUM,
  PermissionConditionSchema
} from "@app/lib/casl/permission-schemas";

export enum OrgPermissionActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

export enum OrgPermissionSsoActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  BypassSsoEnforcement = "bypass-sso-enforcement"
}

export enum OrgPermissionSubOrgActions {
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  DirectAccess = "direct-access",
  LinkGroup = "link-group",
  LinkIdentity = "link-identity"
}

export enum OrgPermissionAppConnectionActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  Connect = "connect",
  RotateCredentials = "rotate-credentials"
}

export enum OrgPermissionAuditLogsActions {
  Read = "read",
  Edit = "edit"
}

// TODO: remove once KMIP clients are fully migrated to KMIP servers (OrgPermissionKmipServerActions).
// This only gates the legacy KMIP proxy flow.
export enum OrgPermissionKmipActions {
  Proxy = "proxy"
}

export enum OrgPermissionMachineIdentityAuthTemplateActions {
  ListTemplates = "list-templates",
  EditTemplates = "edit-templates",
  CreateTemplates = "create-templates",
  DeleteTemplates = "delete-templates",
  UnlinkTemplates = "unlink-templates",
  AttachTemplates = "attach-templates"
}

export enum OrgPermissionAdminConsoleAction {
  AccessAllProjects = "access-all-projects"
}

export enum OrgPermissionSecretShareAction {
  ManageSettings = "manage-settings"
}

export enum OrgPermissionGatewayActions {
  // is there a better word for this. This mean can an identity be a gateway
  CreateGateways = "create-gateways",
  ListGateways = "list-gateways",
  EditGateways = "edit-gateways",
  DeleteGateways = "delete-gateways",
  AttachGateways = "attach-gateways",
  RevokeGatewayAccess = "revoke-gateway-access"
}

export enum OrgPermissionGatewayPoolActions {
  CreateGatewayPools = "create-gateway-pools",
  ListGatewayPools = "list-gateway-pools",
  EditGatewayPools = "edit-gateway-pools",
  DeleteGatewayPools = "delete-gateway-pools",
  AttachGatewayPools = "attach-gateway-pools"
}

export enum OrgPermissionRelayActions {
  CreateRelays = "create-relays",
  ListRelays = "list-relays",
  EditRelays = "edit-relays",
  DeleteRelays = "delete-relays",
  RevokeRelayAccess = "revoke-relay-access"
}

export enum OrgPermissionKmipServerActions {
  CreateKmipServers = "create-kmip-servers",
  ListKmipServers = "list-kmip-servers",
  EditKmipServers = "edit-kmip-servers",
  DeleteKmipServers = "delete-kmip-servers",
  RevokeKmipServerAccess = "revoke-kmip-server-access"
}

export enum OrgPermissionMemberActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  GrantPrivileges = "grant-privileges"
}

export enum OrgPermissionIdentityActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  GrantPrivileges = "grant-privileges",
  RevokeAuth = "revoke-auth",
  EditAuth = "edit-auth",
  CreateToken = "create-token",
  GetToken = "get-token",
  DeleteToken = "delete-token"
}

export enum OrgPermissionGroupActions {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete",
  GrantPrivileges = "grant-privileges",
  AddIdentities = "add-identities",
  AddMembers = "add-members",
  RemoveMembers = "remove-members",
  RemoveIdentities = "remove-identities"
}

export enum OrgPermissionBillingActions {
  Read = "read",
  ManageBilling = "manage-billing"
}

export enum OrgPermissionEmailDomainActions {
  Read = "read",
  Create = "create",
  VerifyDomain = "verify-domain",
  Delete = "delete"
}

export enum OrgPermissionCertManagerActions {
  Read = "read",
  ManageInstance = "manage-instance",
  ManageSettings = "manage-settings"
}

// Project templates also take the generic OrgPermissionActions. Applying is separate from editing because it changes
// every linked project without the project's own permission checks.
export enum OrgPermissionProjectTemplateActions {
  Apply = "apply"
}

export enum OrgPermissionHoneyTokenActions {
  Setup = "setup"
}

export enum OrgPermissionSecretsManagementInsightsActions {
  Read = "read",
  GenerateReport = "generate-report",
  DeleteReport = "delete-report",
  SearchAllSecretValues = "search-all-secret-values"
}

export enum OrgPermissionProjectActions {
  Create = "create",
  RequestAccess = "request-access"
}

export enum OrgPermissionSubjects {
  Workspace = "workspace",
  Project = "project",
  Role = "role",
  Member = "member",
  Settings = "settings",
  IncidentAccount = "incident-contact",
  Sso = "sso",
  Scim = "scim",
  GithubOrgSync = "github-org-sync",
  GithubOrgSyncManual = "github-org-sync-manual",
  Ldap = "ldap",
  Groups = "groups",
  Billing = "billing",
  SecretScanning = "secret-scanning",
  Identity = "identity",
  Kms = "kms",
  AdminConsole = "organization-admin-console",
  MachineIdentityAuthTemplate = "machine-identity-auth-template",
  AuditLogs = "audit-logs",
  AuditLogStreams = "audit-log-streams",
  ProjectTemplates = "project-templates",
  AppConnections = "app-connections",
  Kmip = "kmip",
  KmipServer = "kmip-server",
  Gateway = "gateway",
  GatewayPool = "gateway-pool",
  Relay = "relay",
  SecretShare = "secret-share",
  SubOrganization = "sub-organization",
  EmailDomains = "email-domains",
  CertManager = "certificate-manager",
  HoneyTokens = "honey-tokens",
  OauthClients = "oauth-clients",
  SecretsManagementInsights = "secrets-management-insights"
}

export type AppConnectionSubjectFields = {
  connectionId: string;
};

export type OrgPermissionSet =
  | [OrgPermissionActions.Create, OrgPermissionSubjects.Workspace]
  | [OrgPermissionProjectActions, OrgPermissionSubjects.Project]
  | [OrgPermissionActions, OrgPermissionSubjects.Role]
  | [OrgPermissionSubOrgActions, OrgPermissionSubjects.SubOrganization]
  | [OrgPermissionMemberActions, OrgPermissionSubjects.Member]
  | [OrgPermissionActions, OrgPermissionSubjects.Settings]
  | [OrgPermissionActions, OrgPermissionSubjects.IncidentAccount]
  | [OrgPermissionSsoActions, OrgPermissionSubjects.Sso]
  | [OrgPermissionActions, OrgPermissionSubjects.Scim]
  | [OrgPermissionActions, OrgPermissionSubjects.GithubOrgSync]
  | [OrgPermissionActions, OrgPermissionSubjects.GithubOrgSyncManual]
  | [OrgPermissionActions, OrgPermissionSubjects.Ldap]
  | [OrgPermissionGroupActions, OrgPermissionSubjects.Groups]
  | [OrgPermissionActions, OrgPermissionSubjects.SecretScanning]
  | [OrgPermissionBillingActions, OrgPermissionSubjects.Billing]
  | [OrgPermissionIdentityActions, OrgPermissionSubjects.Identity]
  | [OrgPermissionActions, OrgPermissionSubjects.Kms]
  | [OrgPermissionAuditLogsActions, OrgPermissionSubjects.AuditLogs]
  | [OrgPermissionAuditLogsActions, OrgPermissionSubjects.AuditLogStreams]
  | [OrgPermissionActions, OrgPermissionSubjects.ProjectTemplates]
  | [OrgPermissionProjectTemplateActions, OrgPermissionSubjects.ProjectTemplates]
  | [OrgPermissionGatewayActions, OrgPermissionSubjects.Gateway]
  | [OrgPermissionGatewayPoolActions, OrgPermissionSubjects.GatewayPool]
  | [OrgPermissionRelayActions, OrgPermissionSubjects.Relay]
  | [OrgPermissionKmipServerActions, OrgPermissionSubjects.KmipServer]
  | [
      OrgPermissionAppConnectionActions,
      (
        | OrgPermissionSubjects.AppConnections
        | (ForcedSubject<OrgPermissionSubjects.AppConnections> & AppConnectionSubjectFields)
      )
    ]
  | [OrgPermissionAdminConsoleAction, OrgPermissionSubjects.AdminConsole]
  | [OrgPermissionMachineIdentityAuthTemplateActions, OrgPermissionSubjects.MachineIdentityAuthTemplate]
  | [OrgPermissionKmipActions, OrgPermissionSubjects.Kmip]
  | [OrgPermissionSecretShareAction, OrgPermissionSubjects.SecretShare]
  | [OrgPermissionEmailDomainActions, OrgPermissionSubjects.EmailDomains]
  | [OrgPermissionCertManagerActions, OrgPermissionSubjects.CertManager]
  | [OrgPermissionHoneyTokenActions, OrgPermissionSubjects.HoneyTokens]
  | [OrgPermissionActions, OrgPermissionSubjects.OauthClients]
  | [OrgPermissionSecretsManagementInsightsActions, OrgPermissionSubjects.SecretsManagementInsights];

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

export const OrgPermissionSchema = z.discriminatedUnion("subject", [
  z.object({
    subject: z.literal(OrgPermissionSubjects.Workspace).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_ENUM([OrgPermissionActions.Create]).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Project).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionProjectActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Role).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.SubOrganization).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionSubOrgActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Member).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionMemberActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Settings).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.IncidentAccount).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Sso).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionSsoActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Scim).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.GithubOrgSync).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.GithubOrgSyncManual).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Ldap).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Groups).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionGroupActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.SecretScanning).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Billing).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionBillingActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Identity).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionIdentityActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Kms).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.AuditLogs).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionAuditLogsActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.AuditLogStreams).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionAuditLogsActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.ProjectTemplates).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_ENUM([
      ...Object.values(OrgPermissionActions),
      ...Object.values(OrgPermissionProjectTemplateActions)
    ] as [string, ...string[]]).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.AppConnections).describe("The entity this permission pertains to."),
    inverted: z.boolean().optional().describe("Whether rule allows or forbids."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionAppConnectionActions).describe(
      "Describe what action an entity can take."
    ),
    conditions: AppConnectionConditionSchema.describe(
      "When specified, only matching conditions will be allowed to access given resource."
    ).optional()
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.AdminConsole).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionAdminConsoleAction).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.SecretShare).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionSecretShareAction).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Kmip).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionKmipActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z
      .literal(OrgPermissionSubjects.MachineIdentityAuthTemplate)
      .describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionMachineIdentityAuthTemplateActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Gateway).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionGatewayActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.GatewayPool).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionGatewayPoolActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.Relay).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionRelayActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.KmipServer).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionKmipServerActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.EmailDomains).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionEmailDomainActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.CertManager).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionCertManagerActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.HoneyTokens).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionHoneyTokenActions).describe(
      "Describe what action an entity can take."
    )
  }),
  z.object({
    subject: z.literal(OrgPermissionSubjects.OauthClients).describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionActions).describe("Describe what action an entity can take.")
  }),
  z.object({
    subject: z
      .literal(OrgPermissionSubjects.SecretsManagementInsights)
      .describe("The entity this permission pertains to."),
    action: CASL_ACTION_SCHEMA_NATIVE_ENUM(OrgPermissionSecretsManagementInsightsActions).describe(
      "Describe what action an entity can take."
    )
  })
]);

const buildAdminPermission = () => {
  const { can, rules } = new AbilityBuilder<MongoAbility<OrgPermissionSet>>(createMongoAbility);
  // ws permissions
  can(OrgPermissionActions.Create, OrgPermissionSubjects.Workspace);
  can(OrgPermissionProjectActions.Create, OrgPermissionSubjects.Project);
  can(OrgPermissionProjectActions.RequestAccess, OrgPermissionSubjects.Project);

  can(OrgPermissionSubOrgActions.Create, OrgPermissionSubjects.SubOrganization);
  can(OrgPermissionSubOrgActions.Edit, OrgPermissionSubjects.SubOrganization);
  can(OrgPermissionSubOrgActions.Delete, OrgPermissionSubjects.SubOrganization);
  can(OrgPermissionSubOrgActions.DirectAccess, OrgPermissionSubjects.SubOrganization);
  can(OrgPermissionSubOrgActions.LinkGroup, OrgPermissionSubjects.SubOrganization);
  can(OrgPermissionSubOrgActions.LinkIdentity, OrgPermissionSubjects.SubOrganization);

  // role permission
  can(OrgPermissionActions.Read, OrgPermissionSubjects.Role);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.Role);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.Role);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.Role);

  can(OrgPermissionMemberActions.Read, OrgPermissionSubjects.Member);
  can(OrgPermissionMemberActions.Create, OrgPermissionSubjects.Member);
  can(OrgPermissionMemberActions.Edit, OrgPermissionSubjects.Member);
  can(OrgPermissionMemberActions.Delete, OrgPermissionSubjects.Member);
  can(OrgPermissionMemberActions.GrantPrivileges, OrgPermissionSubjects.Member);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.SecretScanning);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.SecretScanning);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.SecretScanning);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.SecretScanning);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.Settings);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.Settings);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.Settings);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.Settings);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.IncidentAccount);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.IncidentAccount);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.IncidentAccount);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.IncidentAccount);

  can(OrgPermissionSsoActions.Read, OrgPermissionSubjects.Sso);
  can(OrgPermissionSsoActions.Create, OrgPermissionSubjects.Sso);
  can(OrgPermissionSsoActions.Edit, OrgPermissionSubjects.Sso);
  can(OrgPermissionSsoActions.Delete, OrgPermissionSubjects.Sso);
  can(OrgPermissionSsoActions.BypassSsoEnforcement, OrgPermissionSubjects.Sso);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.Scim);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.Scim);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.Scim);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.Scim);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.GithubOrgSync);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.GithubOrgSync);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.GithubOrgSync);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.GithubOrgSync);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.GithubOrgSyncManual);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.GithubOrgSyncManual);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.GithubOrgSyncManual);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.GithubOrgSyncManual);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.Ldap);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.Ldap);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.Ldap);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.Ldap);

  can(OrgPermissionGroupActions.Read, OrgPermissionSubjects.Groups);
  can(OrgPermissionGroupActions.Create, OrgPermissionSubjects.Groups);
  can(OrgPermissionGroupActions.Edit, OrgPermissionSubjects.Groups);
  can(OrgPermissionGroupActions.Delete, OrgPermissionSubjects.Groups);
  can(OrgPermissionGroupActions.GrantPrivileges, OrgPermissionSubjects.Groups);
  can(OrgPermissionGroupActions.AddIdentities, OrgPermissionSubjects.Groups);
  can(OrgPermissionGroupActions.AddMembers, OrgPermissionSubjects.Groups);
  can(OrgPermissionGroupActions.RemoveMembers, OrgPermissionSubjects.Groups);
  can(OrgPermissionGroupActions.RemoveIdentities, OrgPermissionSubjects.Groups);

  can(OrgPermissionBillingActions.Read, OrgPermissionSubjects.Billing);
  can(OrgPermissionBillingActions.ManageBilling, OrgPermissionSubjects.Billing);

  can(OrgPermissionIdentityActions.Read, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.Create, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.Edit, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.Delete, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.GrantPrivileges, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.RevokeAuth, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.EditAuth, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.CreateToken, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.GetToken, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.DeleteToken, OrgPermissionSubjects.Identity);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.Kms);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.Kms);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.Kms);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.Kms);

  can([OrgPermissionAuditLogsActions.Read, OrgPermissionAuditLogsActions.Edit], OrgPermissionSubjects.AuditLogs);

  can([OrgPermissionAuditLogsActions.Read, OrgPermissionAuditLogsActions.Edit], OrgPermissionSubjects.AuditLogStreams);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.ProjectTemplates);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.ProjectTemplates);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.ProjectTemplates);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.ProjectTemplates);
  can(OrgPermissionProjectTemplateActions.Apply, OrgPermissionSubjects.ProjectTemplates);

  can(OrgPermissionAppConnectionActions.Read, OrgPermissionSubjects.AppConnections);
  can(OrgPermissionAppConnectionActions.Create, OrgPermissionSubjects.AppConnections);
  can(OrgPermissionAppConnectionActions.Edit, OrgPermissionSubjects.AppConnections);
  can(OrgPermissionAppConnectionActions.Delete, OrgPermissionSubjects.AppConnections);
  can(OrgPermissionAppConnectionActions.Connect, OrgPermissionSubjects.AppConnections);
  can(OrgPermissionAppConnectionActions.RotateCredentials, OrgPermissionSubjects.AppConnections);

  can(OrgPermissionGatewayActions.ListGateways, OrgPermissionSubjects.Gateway);
  can(OrgPermissionGatewayActions.CreateGateways, OrgPermissionSubjects.Gateway);
  can(OrgPermissionGatewayActions.EditGateways, OrgPermissionSubjects.Gateway);
  can(OrgPermissionGatewayActions.DeleteGateways, OrgPermissionSubjects.Gateway);
  can(OrgPermissionGatewayActions.AttachGateways, OrgPermissionSubjects.Gateway);
  can(OrgPermissionGatewayActions.RevokeGatewayAccess, OrgPermissionSubjects.Gateway);

  can(OrgPermissionGatewayPoolActions.ListGatewayPools, OrgPermissionSubjects.GatewayPool);
  can(OrgPermissionGatewayPoolActions.CreateGatewayPools, OrgPermissionSubjects.GatewayPool);
  can(OrgPermissionGatewayPoolActions.EditGatewayPools, OrgPermissionSubjects.GatewayPool);
  can(OrgPermissionGatewayPoolActions.DeleteGatewayPools, OrgPermissionSubjects.GatewayPool);
  can(OrgPermissionGatewayPoolActions.AttachGatewayPools, OrgPermissionSubjects.GatewayPool);

  can(OrgPermissionRelayActions.ListRelays, OrgPermissionSubjects.Relay);
  can(OrgPermissionRelayActions.CreateRelays, OrgPermissionSubjects.Relay);
  can(OrgPermissionRelayActions.EditRelays, OrgPermissionSubjects.Relay);
  can(OrgPermissionRelayActions.DeleteRelays, OrgPermissionSubjects.Relay);
  can(OrgPermissionRelayActions.RevokeRelayAccess, OrgPermissionSubjects.Relay);

  can(OrgPermissionKmipServerActions.ListKmipServers, OrgPermissionSubjects.KmipServer);
  can(OrgPermissionKmipServerActions.CreateKmipServers, OrgPermissionSubjects.KmipServer);
  can(OrgPermissionKmipServerActions.EditKmipServers, OrgPermissionSubjects.KmipServer);
  can(OrgPermissionKmipServerActions.DeleteKmipServers, OrgPermissionSubjects.KmipServer);
  can(OrgPermissionKmipServerActions.RevokeKmipServerAccess, OrgPermissionSubjects.KmipServer);

  can(OrgPermissionAdminConsoleAction.AccessAllProjects, OrgPermissionSubjects.AdminConsole);

  // the proxy assignment is temporary in order to prevent "more privilege" error during role assignment to MI
  can(OrgPermissionKmipActions.Proxy, OrgPermissionSubjects.Kmip);

  can(OrgPermissionMachineIdentityAuthTemplateActions.ListTemplates, OrgPermissionSubjects.MachineIdentityAuthTemplate);
  can(OrgPermissionMachineIdentityAuthTemplateActions.EditTemplates, OrgPermissionSubjects.MachineIdentityAuthTemplate);
  can(
    OrgPermissionMachineIdentityAuthTemplateActions.CreateTemplates,
    OrgPermissionSubjects.MachineIdentityAuthTemplate
  );
  can(
    OrgPermissionMachineIdentityAuthTemplateActions.DeleteTemplates,
    OrgPermissionSubjects.MachineIdentityAuthTemplate
  );
  can(
    OrgPermissionMachineIdentityAuthTemplateActions.UnlinkTemplates,
    OrgPermissionSubjects.MachineIdentityAuthTemplate
  );
  can(
    OrgPermissionMachineIdentityAuthTemplateActions.AttachTemplates,
    OrgPermissionSubjects.MachineIdentityAuthTemplate
  );

  can(OrgPermissionSecretShareAction.ManageSettings, OrgPermissionSubjects.SecretShare);

  can(OrgPermissionEmailDomainActions.Read, OrgPermissionSubjects.EmailDomains);
  can(OrgPermissionEmailDomainActions.Create, OrgPermissionSubjects.EmailDomains);
  can(OrgPermissionEmailDomainActions.VerifyDomain, OrgPermissionSubjects.EmailDomains);
  can(OrgPermissionEmailDomainActions.Delete, OrgPermissionSubjects.EmailDomains);
  can(OrgPermissionHoneyTokenActions.Setup, OrgPermissionSubjects.HoneyTokens);

  can(OrgPermissionCertManagerActions.Read, OrgPermissionSubjects.CertManager);
  can(OrgPermissionCertManagerActions.ManageInstance, OrgPermissionSubjects.CertManager);
  can(OrgPermissionCertManagerActions.ManageSettings, OrgPermissionSubjects.CertManager);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.OauthClients);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.OauthClients);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.OauthClients);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.OauthClients);

  can(OrgPermissionSecretsManagementInsightsActions.Read, OrgPermissionSubjects.SecretsManagementInsights);
  can(OrgPermissionSecretsManagementInsightsActions.GenerateReport, OrgPermissionSubjects.SecretsManagementInsights);
  can(OrgPermissionSecretsManagementInsightsActions.DeleteReport, OrgPermissionSubjects.SecretsManagementInsights);
  can(
    OrgPermissionSecretsManagementInsightsActions.SearchAllSecretValues,
    OrgPermissionSubjects.SecretsManagementInsights
  );

  return rules;
};

export const orgAdminPermissions = buildAdminPermission();

const buildMemberPermission = () => {
  const { can, rules } = new AbilityBuilder<MongoAbility<OrgPermissionSet>>(createMongoAbility);

  can(OrgPermissionActions.Create, OrgPermissionSubjects.Workspace);
  can(OrgPermissionProjectActions.Create, OrgPermissionSubjects.Project);
  can(OrgPermissionProjectActions.RequestAccess, OrgPermissionSubjects.Project);
  can(OrgPermissionMemberActions.Read, OrgPermissionSubjects.Member);
  can(OrgPermissionGroupActions.Read, OrgPermissionSubjects.Groups);
  can(OrgPermissionActions.Read, OrgPermissionSubjects.Role);
  can(OrgPermissionActions.Read, OrgPermissionSubjects.Settings);
  can(OrgPermissionBillingActions.Read, OrgPermissionSubjects.Billing);
  can(OrgPermissionActions.Read, OrgPermissionSubjects.IncidentAccount);

  can(OrgPermissionActions.Read, OrgPermissionSubjects.SecretScanning);
  can(OrgPermissionActions.Create, OrgPermissionSubjects.SecretScanning);
  can(OrgPermissionActions.Edit, OrgPermissionSubjects.SecretScanning);
  can(OrgPermissionActions.Delete, OrgPermissionSubjects.SecretScanning);

  can(OrgPermissionIdentityActions.Read, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.Create, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.Edit, OrgPermissionSubjects.Identity);
  can(OrgPermissionIdentityActions.Delete, OrgPermissionSubjects.Identity);

  can(OrgPermissionAuditLogsActions.Read, OrgPermissionSubjects.AuditLogs);

  can(OrgPermissionAuditLogsActions.Read, OrgPermissionSubjects.AuditLogStreams);

  can(OrgPermissionAppConnectionActions.Connect, OrgPermissionSubjects.AppConnections);
  can(OrgPermissionGatewayActions.ListGateways, OrgPermissionSubjects.Gateway);
  can(OrgPermissionGatewayActions.CreateGateways, OrgPermissionSubjects.Gateway);
  can(OrgPermissionGatewayActions.AttachGateways, OrgPermissionSubjects.Gateway);

  can(OrgPermissionGatewayPoolActions.ListGatewayPools, OrgPermissionSubjects.GatewayPool);
  can(OrgPermissionGatewayPoolActions.AttachGatewayPools, OrgPermissionSubjects.GatewayPool);

  can(OrgPermissionRelayActions.ListRelays, OrgPermissionSubjects.Relay);
  can(OrgPermissionRelayActions.CreateRelays, OrgPermissionSubjects.Relay);
  can(OrgPermissionRelayActions.EditRelays, OrgPermissionSubjects.Relay);

  can(OrgPermissionMachineIdentityAuthTemplateActions.ListTemplates, OrgPermissionSubjects.MachineIdentityAuthTemplate);
  can(
    OrgPermissionMachineIdentityAuthTemplateActions.UnlinkTemplates,
    OrgPermissionSubjects.MachineIdentityAuthTemplate
  );
  can(
    OrgPermissionMachineIdentityAuthTemplateActions.AttachTemplates,
    OrgPermissionSubjects.MachineIdentityAuthTemplate
  );

  can(OrgPermissionCertManagerActions.Read, OrgPermissionSubjects.CertManager);

  return rules;
};

export const orgMemberPermissions = buildMemberPermission();

const buildNoAccessPermission = () => {
  const { rules } = new AbilityBuilder<MongoAbility<OrgPermissionSet>>(createMongoAbility);
  return rules;
};

export const orgNoAccessPermissions = buildNoAccessPermission();

// Each kind of org member is managed through its own permission subject (ORG_MEMBER_PERMISSIONS).
export enum OrgMemberKind {
  User = "user",
  Identity = "identity",
  Group = "group"
}

type TOrgMemberActions<TSubject, TAction> = {
  subject: TSubject;
  read: TAction;
  create: TAction;
  edit: TAction;
  delete: TAction;
  grantPrivileges: TAction;
};

export type TOrgMemberPermissions =
  | TOrgMemberActions<OrgPermissionSubjects.Member, OrgPermissionMemberActions>
  | TOrgMemberActions<OrgPermissionSubjects.Identity, OrgPermissionIdentityActions>
  | TOrgMemberActions<OrgPermissionSubjects.Groups, OrgPermissionGroupActions>;

export const ORG_MEMBER_PERMISSIONS: Record<OrgMemberKind, TOrgMemberPermissions> = {
  [OrgMemberKind.User]: {
    subject: OrgPermissionSubjects.Member,
    read: OrgPermissionMemberActions.Read,
    create: OrgPermissionMemberActions.Create,
    edit: OrgPermissionMemberActions.Edit,
    delete: OrgPermissionMemberActions.Delete,
    grantPrivileges: OrgPermissionMemberActions.GrantPrivileges
  },
  [OrgMemberKind.Identity]: {
    subject: OrgPermissionSubjects.Identity,
    read: OrgPermissionIdentityActions.Read,
    create: OrgPermissionIdentityActions.Create,
    edit: OrgPermissionIdentityActions.Edit,
    delete: OrgPermissionIdentityActions.Delete,
    grantPrivileges: OrgPermissionIdentityActions.GrantPrivileges
  },
  [OrgMemberKind.Group]: {
    subject: OrgPermissionSubjects.Groups,
    read: OrgPermissionGroupActions.Read,
    create: OrgPermissionGroupActions.Create,
    edit: OrgPermissionGroupActions.Edit,
    delete: OrgPermissionGroupActions.Delete,
    grantPrivileges: OrgPermissionGroupActions.GrantPrivileges
  }
};
