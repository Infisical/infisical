// Code generated from backend/src/domains/platform/organizations/ce/models/permissions/org-permission-set.ts; DO NOT EDIT.

package orgpermission

import "github.com/infisical/api/internal/platform/permission/casl"

const (
	OrgActionRead   = "read"
	OrgActionCreate = "create"
	OrgActionEdit   = "edit"
	OrgActionDelete = "delete"
)

const (
	SsoActionRead                 = "read"
	SsoActionCreate               = "create"
	SsoActionEdit                 = "edit"
	SsoActionDelete               = "delete"
	SsoActionBypassSsoEnforcement = "bypass-sso-enforcement"
)

const (
	SubOrgActionCreate       = "create"
	SubOrgActionEdit         = "edit"
	SubOrgActionDelete       = "delete"
	SubOrgActionDirectAccess = "direct-access"
	SubOrgActionLinkGroup    = "link-group"
	SubOrgActionLinkIdentity = "link-identity"
)

const (
	AppConnectionActionRead              = "read"
	AppConnectionActionCreate            = "create"
	AppConnectionActionEdit              = "edit"
	AppConnectionActionDelete            = "delete"
	AppConnectionActionConnect           = "connect"
	AppConnectionActionRotateCredentials = "rotate-credentials"
)

const (
	AuditLogsActionRead = "read"
	AuditLogsActionEdit = "edit"
)

const (
	KmipActionProxy = "proxy"
)

const (
	MachineIdentityAuthTemplateActionListTemplates   = "list-templates"
	MachineIdentityAuthTemplateActionEditTemplates   = "edit-templates"
	MachineIdentityAuthTemplateActionCreateTemplates = "create-templates"
	MachineIdentityAuthTemplateActionDeleteTemplates = "delete-templates"
	MachineIdentityAuthTemplateActionUnlinkTemplates = "unlink-templates"
	MachineIdentityAuthTemplateActionAttachTemplates = "attach-templates"
)

const (
	AdminConsoleActionAccessAllProjects = "access-all-projects"
)

const (
	SecretShareActionManageSettings = "manage-settings"
)

const (
	GatewayActionCreateGateways      = "create-gateways"
	GatewayActionListGateways        = "list-gateways"
	GatewayActionEditGateways        = "edit-gateways"
	GatewayActionDeleteGateways      = "delete-gateways"
	GatewayActionAttachGateways      = "attach-gateways"
	GatewayActionRevokeGatewayAccess = "revoke-gateway-access"
)

const (
	GatewayPoolActionCreateGatewayPools = "create-gateway-pools"
	GatewayPoolActionListGatewayPools   = "list-gateway-pools"
	GatewayPoolActionEditGatewayPools   = "edit-gateway-pools"
	GatewayPoolActionDeleteGatewayPools = "delete-gateway-pools"
	GatewayPoolActionAttachGatewayPools = "attach-gateway-pools"
)

const (
	RelayActionCreateRelays      = "create-relays"
	RelayActionListRelays        = "list-relays"
	RelayActionEditRelays        = "edit-relays"
	RelayActionDeleteRelays      = "delete-relays"
	RelayActionRevokeRelayAccess = "revoke-relay-access"
)

const (
	KmipServerActionCreateKmipServers      = "create-kmip-servers"
	KmipServerActionListKmipServers        = "list-kmip-servers"
	KmipServerActionEditKmipServers        = "edit-kmip-servers"
	KmipServerActionDeleteKmipServers      = "delete-kmip-servers"
	KmipServerActionRevokeKmipServerAccess = "revoke-kmip-server-access"
)

const (
	MemberActionRead            = "read"
	MemberActionCreate          = "create"
	MemberActionEdit            = "edit"
	MemberActionDelete          = "delete"
	MemberActionGrantPrivileges = "grant-privileges"
)

const (
	IdentityActionRead            = "read"
	IdentityActionCreate          = "create"
	IdentityActionEdit            = "edit"
	IdentityActionDelete          = "delete"
	IdentityActionGrantPrivileges = "grant-privileges"
	IdentityActionRevokeAuth      = "revoke-auth"
	IdentityActionEditAuth        = "edit-auth"
	IdentityActionCreateToken     = "create-token"
	IdentityActionGetToken        = "get-token"
	IdentityActionDeleteToken     = "delete-token"
)

const (
	GroupActionRead             = "read"
	GroupActionCreate           = "create"
	GroupActionEdit             = "edit"
	GroupActionDelete           = "delete"
	GroupActionGrantPrivileges  = "grant-privileges"
	GroupActionAddIdentities    = "add-identities"
	GroupActionAddMembers       = "add-members"
	GroupActionRemoveMembers    = "remove-members"
	GroupActionRemoveIdentities = "remove-identities"
)

const (
	BillingActionRead          = "read"
	BillingActionManageBilling = "manage-billing"
)

const (
	EmailDomainActionRead         = "read"
	EmailDomainActionCreate       = "create"
	EmailDomainActionVerifyDomain = "verify-domain"
	EmailDomainActionDelete       = "delete"
)

const (
	CertManagerActionRead           = "read"
	CertManagerActionManageInstance = "manage-instance"
	CertManagerActionManageSettings = "manage-settings"
)

const (
	HoneyTokenActionSetup = "setup"
)

const (
	SecretsManagementInsightsActionRead                  = "read"
	SecretsManagementInsightsActionGenerateReport        = "generate-report"
	SecretsManagementInsightsActionDeleteReport          = "delete-report"
	SecretsManagementInsightsActionSearchAllSecretValues = "search-all-secret-values"
)

const (
	ProjectActionCreate        = "create"
	ProjectActionRequestAccess = "request-access"
)

// Subject is an organization permission subject (OrgPermissionSubjects).
type Subject = string

const (
	SubjectWorkspace                   Subject = "workspace"
	SubjectProject                     Subject = "project"
	SubjectRole                        Subject = "role"
	SubjectMember                      Subject = "member"
	SubjectSettings                    Subject = "settings"
	SubjectIncidentAccount             Subject = "incident-contact"
	SubjectSso                         Subject = "sso"
	SubjectScim                        Subject = "scim"
	SubjectGithubOrgSync               Subject = "github-org-sync"
	SubjectGithubOrgSyncManual         Subject = "github-org-sync-manual"
	SubjectLdap                        Subject = "ldap"
	SubjectGroups                      Subject = "groups"
	SubjectBilling                     Subject = "billing"
	SubjectSecretScanning              Subject = "secret-scanning"
	SubjectIdentity                    Subject = "identity"
	SubjectKms                         Subject = "kms"
	SubjectAdminConsole                Subject = "organization-admin-console"
	SubjectMachineIdentityAuthTemplate Subject = "machine-identity-auth-template"
	SubjectAuditLogs                   Subject = "audit-logs"
	SubjectAuditLogStreams             Subject = "audit-log-streams"
	SubjectProjectTemplates            Subject = "project-templates"
	SubjectAppConnections              Subject = "app-connections"
	SubjectKmip                        Subject = "kmip"
	SubjectKmipServer                  Subject = "kmip-server"
	SubjectGateway                     Subject = "gateway"
	SubjectGatewayPool                 Subject = "gateway-pool"
	SubjectRelay                       Subject = "relay"
	SubjectSecretShare                 Subject = "secret-share"
	SubjectSubOrganization             Subject = "sub-organization"
	SubjectEmailDomains                Subject = "email-domains"
	SubjectCertManager                 Subject = "certificate-manager"
	SubjectHoneyTokens                 Subject = "honey-tokens"
	SubjectOauthClients                Subject = "oauth-clients"
	SubjectSecretsManagementInsights   Subject = "secrets-management-insights"
)

// adminRules are the rules of the built-in admin role, in the order clients see them.
var adminRules = []casl.Rule{
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectWorkspace}},
	{Action: casl.StringList{ProjectActionCreate}, Subject: casl.StringList{SubjectProject}},
	{Action: casl.StringList{ProjectActionRequestAccess}, Subject: casl.StringList{SubjectProject}},
	{Action: casl.StringList{SubOrgActionCreate}, Subject: casl.StringList{SubjectSubOrganization}},
	{Action: casl.StringList{SubOrgActionEdit}, Subject: casl.StringList{SubjectSubOrganization}},
	{Action: casl.StringList{SubOrgActionDelete}, Subject: casl.StringList{SubjectSubOrganization}},
	{Action: casl.StringList{SubOrgActionDirectAccess}, Subject: casl.StringList{SubjectSubOrganization}},
	{Action: casl.StringList{SubOrgActionLinkGroup}, Subject: casl.StringList{SubjectSubOrganization}},
	{Action: casl.StringList{SubOrgActionLinkIdentity}, Subject: casl.StringList{SubjectSubOrganization}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectRole}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectRole}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectRole}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectRole}},
	{Action: casl.StringList{MemberActionRead}, Subject: casl.StringList{SubjectMember}},
	{Action: casl.StringList{MemberActionCreate}, Subject: casl.StringList{SubjectMember}},
	{Action: casl.StringList{MemberActionEdit}, Subject: casl.StringList{SubjectMember}},
	{Action: casl.StringList{MemberActionDelete}, Subject: casl.StringList{SubjectMember}},
	{Action: casl.StringList{MemberActionGrantPrivileges}, Subject: casl.StringList{SubjectMember}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectSecretScanning}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectSecretScanning}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectSecretScanning}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectSecretScanning}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectSettings}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectSettings}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectSettings}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectSettings}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectIncidentAccount}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectIncidentAccount}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectIncidentAccount}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectIncidentAccount}},
	{Action: casl.StringList{SsoActionRead}, Subject: casl.StringList{SubjectSso}},
	{Action: casl.StringList{SsoActionCreate}, Subject: casl.StringList{SubjectSso}},
	{Action: casl.StringList{SsoActionEdit}, Subject: casl.StringList{SubjectSso}},
	{Action: casl.StringList{SsoActionDelete}, Subject: casl.StringList{SubjectSso}},
	{Action: casl.StringList{SsoActionBypassSsoEnforcement}, Subject: casl.StringList{SubjectSso}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectScim}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectScim}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectScim}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectScim}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectGithubOrgSync}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectGithubOrgSync}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectGithubOrgSync}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectGithubOrgSync}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectGithubOrgSyncManual}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectGithubOrgSyncManual}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectGithubOrgSyncManual}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectGithubOrgSyncManual}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectLdap}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectLdap}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectLdap}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectLdap}},
	{Action: casl.StringList{GroupActionRead}, Subject: casl.StringList{SubjectGroups}},
	{Action: casl.StringList{GroupActionCreate}, Subject: casl.StringList{SubjectGroups}},
	{Action: casl.StringList{GroupActionEdit}, Subject: casl.StringList{SubjectGroups}},
	{Action: casl.StringList{GroupActionDelete}, Subject: casl.StringList{SubjectGroups}},
	{Action: casl.StringList{GroupActionGrantPrivileges}, Subject: casl.StringList{SubjectGroups}},
	{Action: casl.StringList{GroupActionAddIdentities}, Subject: casl.StringList{SubjectGroups}},
	{Action: casl.StringList{GroupActionAddMembers}, Subject: casl.StringList{SubjectGroups}},
	{Action: casl.StringList{GroupActionRemoveMembers}, Subject: casl.StringList{SubjectGroups}},
	{Action: casl.StringList{GroupActionRemoveIdentities}, Subject: casl.StringList{SubjectGroups}},
	{Action: casl.StringList{BillingActionRead}, Subject: casl.StringList{SubjectBilling}},
	{Action: casl.StringList{BillingActionManageBilling}, Subject: casl.StringList{SubjectBilling}},
	{Action: casl.StringList{IdentityActionRead}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionCreate}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionEdit}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionDelete}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionGrantPrivileges}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionRevokeAuth}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionEditAuth}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionCreateToken}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionGetToken}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionDeleteToken}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectKms}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectKms}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectKms}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectKms}},
	{Action: casl.StringList{AuditLogsActionRead, AuditLogsActionEdit}, Subject: casl.StringList{SubjectAuditLogs}, ActionIsList: true},
	{Action: casl.StringList{AuditLogsActionRead, AuditLogsActionEdit}, Subject: casl.StringList{SubjectAuditLogStreams}, ActionIsList: true},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectProjectTemplates}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectProjectTemplates}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectProjectTemplates}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectProjectTemplates}},
	{Action: casl.StringList{AppConnectionActionRead}, Subject: casl.StringList{SubjectAppConnections}},
	{Action: casl.StringList{AppConnectionActionCreate}, Subject: casl.StringList{SubjectAppConnections}},
	{Action: casl.StringList{AppConnectionActionEdit}, Subject: casl.StringList{SubjectAppConnections}},
	{Action: casl.StringList{AppConnectionActionDelete}, Subject: casl.StringList{SubjectAppConnections}},
	{Action: casl.StringList{AppConnectionActionConnect}, Subject: casl.StringList{SubjectAppConnections}},
	{Action: casl.StringList{AppConnectionActionRotateCredentials}, Subject: casl.StringList{SubjectAppConnections}},
	{Action: casl.StringList{GatewayActionListGateways}, Subject: casl.StringList{SubjectGateway}},
	{Action: casl.StringList{GatewayActionCreateGateways}, Subject: casl.StringList{SubjectGateway}},
	{Action: casl.StringList{GatewayActionEditGateways}, Subject: casl.StringList{SubjectGateway}},
	{Action: casl.StringList{GatewayActionDeleteGateways}, Subject: casl.StringList{SubjectGateway}},
	{Action: casl.StringList{GatewayActionAttachGateways}, Subject: casl.StringList{SubjectGateway}},
	{Action: casl.StringList{GatewayActionRevokeGatewayAccess}, Subject: casl.StringList{SubjectGateway}},
	{Action: casl.StringList{GatewayPoolActionListGatewayPools}, Subject: casl.StringList{SubjectGatewayPool}},
	{Action: casl.StringList{GatewayPoolActionCreateGatewayPools}, Subject: casl.StringList{SubjectGatewayPool}},
	{Action: casl.StringList{GatewayPoolActionEditGatewayPools}, Subject: casl.StringList{SubjectGatewayPool}},
	{Action: casl.StringList{GatewayPoolActionDeleteGatewayPools}, Subject: casl.StringList{SubjectGatewayPool}},
	{Action: casl.StringList{GatewayPoolActionAttachGatewayPools}, Subject: casl.StringList{SubjectGatewayPool}},
	{Action: casl.StringList{RelayActionListRelays}, Subject: casl.StringList{SubjectRelay}},
	{Action: casl.StringList{RelayActionCreateRelays}, Subject: casl.StringList{SubjectRelay}},
	{Action: casl.StringList{RelayActionEditRelays}, Subject: casl.StringList{SubjectRelay}},
	{Action: casl.StringList{RelayActionDeleteRelays}, Subject: casl.StringList{SubjectRelay}},
	{Action: casl.StringList{RelayActionRevokeRelayAccess}, Subject: casl.StringList{SubjectRelay}},
	{Action: casl.StringList{KmipServerActionListKmipServers}, Subject: casl.StringList{SubjectKmipServer}},
	{Action: casl.StringList{KmipServerActionCreateKmipServers}, Subject: casl.StringList{SubjectKmipServer}},
	{Action: casl.StringList{KmipServerActionEditKmipServers}, Subject: casl.StringList{SubjectKmipServer}},
	{Action: casl.StringList{KmipServerActionDeleteKmipServers}, Subject: casl.StringList{SubjectKmipServer}},
	{Action: casl.StringList{KmipServerActionRevokeKmipServerAccess}, Subject: casl.StringList{SubjectKmipServer}},
	{Action: casl.StringList{AdminConsoleActionAccessAllProjects}, Subject: casl.StringList{SubjectAdminConsole}},
	{Action: casl.StringList{KmipActionProxy}, Subject: casl.StringList{SubjectKmip}},
	{Action: casl.StringList{MachineIdentityAuthTemplateActionListTemplates}, Subject: casl.StringList{SubjectMachineIdentityAuthTemplate}},
	{Action: casl.StringList{MachineIdentityAuthTemplateActionEditTemplates}, Subject: casl.StringList{SubjectMachineIdentityAuthTemplate}},
	{Action: casl.StringList{MachineIdentityAuthTemplateActionCreateTemplates}, Subject: casl.StringList{SubjectMachineIdentityAuthTemplate}},
	{Action: casl.StringList{MachineIdentityAuthTemplateActionDeleteTemplates}, Subject: casl.StringList{SubjectMachineIdentityAuthTemplate}},
	{Action: casl.StringList{MachineIdentityAuthTemplateActionUnlinkTemplates}, Subject: casl.StringList{SubjectMachineIdentityAuthTemplate}},
	{Action: casl.StringList{MachineIdentityAuthTemplateActionAttachTemplates}, Subject: casl.StringList{SubjectMachineIdentityAuthTemplate}},
	{Action: casl.StringList{SecretShareActionManageSettings}, Subject: casl.StringList{SubjectSecretShare}},
	{Action: casl.StringList{EmailDomainActionRead}, Subject: casl.StringList{SubjectEmailDomains}},
	{Action: casl.StringList{EmailDomainActionCreate}, Subject: casl.StringList{SubjectEmailDomains}},
	{Action: casl.StringList{EmailDomainActionVerifyDomain}, Subject: casl.StringList{SubjectEmailDomains}},
	{Action: casl.StringList{EmailDomainActionDelete}, Subject: casl.StringList{SubjectEmailDomains}},
	{Action: casl.StringList{HoneyTokenActionSetup}, Subject: casl.StringList{SubjectHoneyTokens}},
	{Action: casl.StringList{CertManagerActionRead}, Subject: casl.StringList{SubjectCertManager}},
	{Action: casl.StringList{CertManagerActionManageInstance}, Subject: casl.StringList{SubjectCertManager}},
	{Action: casl.StringList{CertManagerActionManageSettings}, Subject: casl.StringList{SubjectCertManager}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectOauthClients}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectOauthClients}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectOauthClients}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectOauthClients}},
	{Action: casl.StringList{SecretsManagementInsightsActionRead}, Subject: casl.StringList{SubjectSecretsManagementInsights}},
	{Action: casl.StringList{SecretsManagementInsightsActionGenerateReport}, Subject: casl.StringList{SubjectSecretsManagementInsights}},
	{Action: casl.StringList{SecretsManagementInsightsActionDeleteReport}, Subject: casl.StringList{SubjectSecretsManagementInsights}},
	{Action: casl.StringList{SecretsManagementInsightsActionSearchAllSecretValues}, Subject: casl.StringList{SubjectSecretsManagementInsights}},
}

// memberRules are the rules of the built-in member role, in the order clients see them.
var memberRules = []casl.Rule{
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectWorkspace}},
	{Action: casl.StringList{ProjectActionCreate}, Subject: casl.StringList{SubjectProject}},
	{Action: casl.StringList{ProjectActionRequestAccess}, Subject: casl.StringList{SubjectProject}},
	{Action: casl.StringList{MemberActionRead}, Subject: casl.StringList{SubjectMember}},
	{Action: casl.StringList{GroupActionRead}, Subject: casl.StringList{SubjectGroups}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectRole}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectSettings}},
	{Action: casl.StringList{BillingActionRead}, Subject: casl.StringList{SubjectBilling}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectIncidentAccount}},
	{Action: casl.StringList{OrgActionRead}, Subject: casl.StringList{SubjectSecretScanning}},
	{Action: casl.StringList{OrgActionCreate}, Subject: casl.StringList{SubjectSecretScanning}},
	{Action: casl.StringList{OrgActionEdit}, Subject: casl.StringList{SubjectSecretScanning}},
	{Action: casl.StringList{OrgActionDelete}, Subject: casl.StringList{SubjectSecretScanning}},
	{Action: casl.StringList{IdentityActionRead}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionCreate}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionEdit}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{IdentityActionDelete}, Subject: casl.StringList{SubjectIdentity}},
	{Action: casl.StringList{AuditLogsActionRead}, Subject: casl.StringList{SubjectAuditLogs}},
	{Action: casl.StringList{AuditLogsActionRead}, Subject: casl.StringList{SubjectAuditLogStreams}},
	{Action: casl.StringList{AppConnectionActionConnect}, Subject: casl.StringList{SubjectAppConnections}},
	{Action: casl.StringList{GatewayActionListGateways}, Subject: casl.StringList{SubjectGateway}},
	{Action: casl.StringList{GatewayActionCreateGateways}, Subject: casl.StringList{SubjectGateway}},
	{Action: casl.StringList{GatewayActionAttachGateways}, Subject: casl.StringList{SubjectGateway}},
	{Action: casl.StringList{GatewayPoolActionListGatewayPools}, Subject: casl.StringList{SubjectGatewayPool}},
	{Action: casl.StringList{GatewayPoolActionAttachGatewayPools}, Subject: casl.StringList{SubjectGatewayPool}},
	{Action: casl.StringList{RelayActionListRelays}, Subject: casl.StringList{SubjectRelay}},
	{Action: casl.StringList{RelayActionCreateRelays}, Subject: casl.StringList{SubjectRelay}},
	{Action: casl.StringList{RelayActionEditRelays}, Subject: casl.StringList{SubjectRelay}},
	{Action: casl.StringList{MachineIdentityAuthTemplateActionListTemplates}, Subject: casl.StringList{SubjectMachineIdentityAuthTemplate}},
	{Action: casl.StringList{MachineIdentityAuthTemplateActionUnlinkTemplates}, Subject: casl.StringList{SubjectMachineIdentityAuthTemplate}},
	{Action: casl.StringList{MachineIdentityAuthTemplateActionAttachTemplates}, Subject: casl.StringList{SubjectMachineIdentityAuthTemplate}},
	{Action: casl.StringList{CertManagerActionRead}, Subject: casl.StringList{SubjectCertManager}},
}
