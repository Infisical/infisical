// Code generated from backend/src/domains/platform/audit-log-core/ce/models/catalog; DO NOT EDIT.

package auditlog

import "time"

type AgentVaultProxyRegisterEventMetadata struct {
	ProxyID     string  `json:"proxyId"`
	Name        string  `json:"name"`
	Description *string `json:"description"`
}

type AgentVaultProxyTokenReissueEventMetadata struct {
	ProxyID string `json:"proxyId"`
	Name    string `json:"name"`
}

type AgentVaultProxyTokenRotateEventMetadata struct {
	ProxyID string `json:"proxyId"`
	Name    string `json:"name"`
}

type AgentVaultProxyEnrollEventMetadata struct {
	ProxyID            string `json:"proxyId"`
	Name               string `json:"name"`
	RootCAFingerprint  string `json:"rootCaFingerprint"`
	ReplacedExistingCA bool   `json:"replacedExistingCa"`
}

type AgentVaultProxyUpdateEventMetadata struct {
	ProxyID       string  `json:"proxyId"`
	Name          string  `json:"name"`
	Description   *string `json:"description,omitempty"`
	TrafficPolicy *string `json:"trafficPolicy,omitempty"`
	AllowedHosts  *string `json:"allowedHosts,omitempty"`
	PollInterval  *int    `json:"pollInterval,omitempty"`
}

type AgentVaultProxyRevokeEventMetadata struct {
	ProxyID string `json:"proxyId"`
	Name    string `json:"name"`
}

type AgentVaultProxyDeleteEventMetadata struct {
	ProxyID string `json:"proxyId"`
	Name    string `json:"name"`
}

type AgentVaultMcpGatewayCreateEventMetadata struct {
	McpGatewayID string  `json:"mcpGatewayId"`
	Name         string  `json:"name"`
	Description  *string `json:"description"`
	PublicURL    string  `json:"publicUrl"`
}

type AgentVaultMcpGatewayUpdateEventMetadata struct {
	McpGatewayID                string  `json:"mcpGatewayId"`
	Name                        string  `json:"name"`
	Description                 *string `json:"description,omitempty"`
	PublicURL                   *string `json:"publicUrl,omitempty"`
	PollInterval                *int    `json:"pollInterval,omitempty"`
	Enabled                     *bool   `json:"enabled,omitempty"`
	DisconnectedAppSessionCount *int    `json:"disconnectedAppSessionCount,omitempty"`
}

type AgentVaultMcpGatewayTokenRotateEventMetadata struct {
	McpGatewayID string `json:"mcpGatewayId"`
	Name         string `json:"name"`
}

type AgentVaultMcpGatewayRevokeEventMetadata struct {
	McpGatewayID string `json:"mcpGatewayId"`
	Name         string `json:"name"`
}

type AgentVaultMcpGatewayDeleteEventMetadata struct {
	McpGatewayID                string `json:"mcpGatewayId"`
	Name                        string `json:"name"`
	DisconnectedAppSessionCount int    `json:"disconnectedAppSessionCount"`
}

type AgentVaultSessionLogSettingsUpdateEventMetadata struct {
	Enabled                   bool    `json:"enabled"`
	StorageType               *string `json:"storageType"`
	AppConnectionID           *string `json:"appConnectionId"`
	AppConnectionName         *string `json:"appConnectionName"`
	Bucket                    *string `json:"bucket"`
	Region                    *string `json:"region"`
	KeyPrefix                 *string `json:"keyPrefix"`
	PreviousStorageType       *string `json:"previousStorageType,omitempty"`
	PreviousAppConnectionID   *string `json:"previousAppConnectionId,omitempty"`
	PreviousAppConnectionName *string `json:"previousAppConnectionName,omitempty"`
	PreviousBucket            *string `json:"previousBucket,omitempty"`
	PreviousRegion            *string `json:"previousRegion,omitempty"`
	PreviousKeyPrefix         *string `json:"previousKeyPrefix,omitempty"`
}

type AgentVaultAllowedAppsUpdateEventMetadata struct {
	Apps                        map[string]*bool `json:"apps,omitempty"`
	AllowOtherApps              *bool            `json:"allowOtherApps,omitempty"`
	DisconnectedAppSessionCount int              `json:"disconnectedAppSessionCount"`
}

type AgentVaultAccessBundleCreateEventMetadata struct {
	AccessBundleID string  `json:"accessBundleId"`
	Name           string  `json:"name"`
	Description    *string `json:"description,omitempty"`
}

type AgentVaultAccessBundleUpdateEventMetadata struct {
	AccessBundleID string  `json:"accessBundleId"`
	Name           string  `json:"name"`
	Description    *string `json:"description,omitempty"`
}

type AgentVaultAccessBundleDeleteEventMetadata struct {
	AccessBundleID string `json:"accessBundleId"`
	Name           string `json:"name"`
}

type AgentVaultServiceCreateEventMetadata struct {
	AccessBundleID           *string                                                 `json:"accessBundleId,omitempty"`
	AccessBundleName         *string                                                 `json:"accessBundleName,omitempty"`
	AccessBundles            []AgentVaultServiceCreateEventMetadataAccessBundlesItem `json:"accessBundles,omitempty"`
	ServiceID                string                                                  `json:"serviceId"`
	Name                     string                                                  `json:"name"`
	Description              *string                                                 `json:"description,omitempty"`
	ServiceType              string                                                  `json:"serviceType"`
	ServerURL                *string                                                 `json:"serverUrl,omitempty"`
	Transport                *string                                                 `json:"transport,omitempty"`
	Host                     *string                                                 `json:"host,omitempty"`
	Port                     *int                                                    `json:"port,omitempty"`
	NativePort               *int                                                    `json:"nativePort,omitempty"`
	Database                 *string                                                 `json:"database,omitempty"`
	TLSEnabled               *bool                                                   `json:"tlsEnabled,omitempty"`
	TLSVerify                *bool                                                   `json:"tlsVerify,omitempty"`
	HasTLSCA                 *bool                                                   `json:"hasTlsCa,omitempty"`
	HostPattern              *string                                                 `json:"hostPattern,omitempty"`
	CredentialType           string                                                  `json:"credentialType"`
	OauthIssuer              *string                                                 `json:"oauthIssuer,omitempty"`
	OauthScopes              []string                                                `json:"oauthScopes,omitempty"`
	OauthServerURL           *string                                                 `json:"oauthServerUrl,omitempty"`
	OauthTokenEndpoint       *string                                                 `json:"oauthTokenEndpoint,omitempty"`
	OauthVariable            *AgentVaultServiceCreateEventMetadataOauthVariable      `json:"oauthVariable,omitempty"`
	HeaderName               *string                                                 `json:"headerName,omitempty"`
	HeaderPrefix             *string                                                 `json:"headerPrefix,omitempty"`
	AllowedMethods           []string                                                `json:"allowedMethods,omitempty"`
	AllowedPathPrefixes      []string                                                `json:"allowedPathPrefixes,omitempty"`
	AllowedTools             []string                                                `json:"allowedTools,omitempty"`
	ResponseMasking          *AgentVaultResponseMaskingAudit                         `json:"responseMasking,omitempty"`
	MemberProvidedFields     []string                                                `json:"memberProvidedFields,omitempty"`
	CustomHeaderNames        []string                                                `json:"customHeaderNames,omitempty"`
	SubstitutionPlaceholders []string                                                `json:"substitutionPlaceholders,omitempty"`
	VariableKeys             []string                                                `json:"variableKeys,omitempty"`
	Hook                     *AgentVaultServiceHookAudit                             `json:"hook,omitempty"`
	HookURL                  *string                                                 `json:"hookUrl,omitempty"`
}

type AgentVaultServiceCreateEventMetadataAccessBundlesItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type AgentVaultServiceCreateEventMetadataOauthVariable struct {
	ID  string `json:"id"`
	Key string `json:"key"`
}

type AgentVaultResponseMaskingAudit struct {
	Presets  []string `json:"presets"`
	Patterns []string `json:"patterns"`
	JSONKeys []string `json:"jsonKeys"`
}

type AgentVaultServiceHookAudit struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Methods []string `json:"methods,omitempty"`
	Paths   []string `json:"paths,omitempty"`
	Tools   []string `json:"tools,omitempty"`
}

type AgentVaultServiceUpdateEventMetadata struct {
	AccessBundleID           *string                                            `json:"accessBundleId,omitempty"`
	AccessBundleName         *string                                            `json:"accessBundleName,omitempty"`
	ServiceID                string                                             `json:"serviceId"`
	ServiceName              *string                                            `json:"serviceName,omitempty"`
	Name                     *string                                            `json:"name,omitempty"`
	Description              *string                                            `json:"description,omitempty"`
	ServiceType              string                                             `json:"serviceType"`
	ServerURL                *string                                            `json:"serverUrl,omitempty"`
	Transport                *string                                            `json:"transport,omitempty"`
	Host                     *string                                            `json:"host,omitempty"`
	Port                     *int                                               `json:"port,omitempty"`
	NativePort               *int                                               `json:"nativePort,omitempty"`
	Database                 *string                                            `json:"database,omitempty"`
	TLSEnabled               *bool                                              `json:"tlsEnabled,omitempty"`
	TLSVerify                *bool                                              `json:"tlsVerify,omitempty"`
	TLSCAChanged             *string                                            `json:"tlsCaChanged,omitempty"`
	HookChanged              *string                                            `json:"hookChanged,omitempty"`
	Hook                     *AgentVaultServiceHookAudit                        `json:"hook,omitempty"`
	PreviousHook             *AgentVaultServiceHookAudit                        `json:"previousHook,omitempty"`
	HookURL                  *string                                            `json:"hookUrl,omitempty"`
	HookSecretReplaced       *bool                                              `json:"hookSecretReplaced,omitempty"`
	HostPattern              *string                                            `json:"hostPattern,omitempty"`
	CredentialType           *string                                            `json:"credentialType,omitempty"`
	OauthIssuer              *string                                            `json:"oauthIssuer,omitempty"`
	OauthScopes              []string                                           `json:"oauthScopes,omitempty"`
	OauthServerURL           *string                                            `json:"oauthServerUrl,omitempty"`
	OauthTokenEndpoint       *string                                            `json:"oauthTokenEndpoint,omitempty"`
	OauthVariable            *AgentVaultServiceUpdateEventMetadataOauthVariable `json:"oauthVariable,omitempty"`
	HeaderName               *string                                            `json:"headerName,omitempty"`
	HeaderPrefix             *string                                            `json:"headerPrefix,omitempty"`
	AllowedMethods           []string                                           `json:"allowedMethods,omitempty"`
	AllowedPathPrefixes      []string                                           `json:"allowedPathPrefixes,omitempty"`
	AllowedTools             []string                                           `json:"allowedTools,omitempty"`
	ResponseMasking          *AgentVaultResponseMaskingAudit                    `json:"responseMasking,omitempty"`
	MemberProvidedFields     []string                                           `json:"memberProvidedFields,omitempty"`
	CustomHeaderNames        []string                                           `json:"customHeaderNames,omitempty"`
	CustomHeadersReplaced    []string                                           `json:"customHeadersReplaced,omitempty"`
	SubstitutionPlaceholders []string                                           `json:"substitutionPlaceholders,omitempty"`
	SubstitutionsReplaced    []string                                           `json:"substitutionsReplaced,omitempty"`
	CredentialReplaced       bool                                               `json:"credentialReplaced"`
	PersonalValuesCleared    *bool                                              `json:"personalValuesCleared,omitempty"`
	VariableKeys             []string                                           `json:"variableKeys,omitempty"`
}

type AgentVaultServiceUpdateEventMetadataOauthVariable struct {
	ID  string `json:"id"`
	Key string `json:"key"`
}

type AgentVaultServiceDeleteEventMetadata struct {
	AccessBundleID   *string                                                 `json:"accessBundleId,omitempty"`
	AccessBundleName *string                                                 `json:"accessBundleName,omitempty"`
	AccessBundles    []AgentVaultServiceDeleteEventMetadataAccessBundlesItem `json:"accessBundles,omitempty"`
	ServiceID        string                                                  `json:"serviceId"`
	Name             string                                                  `json:"name"`
}

type AgentVaultServiceDeleteEventMetadataAccessBundlesItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type AgentVaultVariableCreateEventMetadata struct {
	AccessBundleID     *string  `json:"accessBundleId,omitempty"`
	AccessBundleName   *string  `json:"accessBundleName,omitempty"`
	VariableID         string   `json:"variableId"`
	Key                string   `json:"key"`
	Scope              *string  `json:"scope,omitempty"`
	Type               *string  `json:"type,omitempty"`
	OauthIssuer        *string  `json:"oauthIssuer,omitempty"`
	OauthTokenEndpoint *string  `json:"oauthTokenEndpoint,omitempty"`
	OauthScopes        []string `json:"oauthScopes,omitempty"`
}

type AgentVaultVariableUpdateEventMetadata struct {
	AccessBundleID     *string  `json:"accessBundleId,omitempty"`
	AccessBundleName   *string  `json:"accessBundleName,omitempty"`
	VariableID         string   `json:"variableId"`
	Key                string   `json:"key"`
	Scope              *string  `json:"scope,omitempty"`
	Type               *string  `json:"type,omitempty"`
	OauthIssuer        *string  `json:"oauthIssuer,omitempty"`
	OauthTokenEndpoint *string  `json:"oauthTokenEndpoint,omitempty"`
	OauthScopes        []string `json:"oauthScopes,omitempty"`
	PreviousKey        *string  `json:"previousKey,omitempty"`
	ValueReplaced      bool     `json:"valueReplaced"`
}

type AgentVaultVariableDeleteEventMetadata struct {
	AccessBundleID     *string  `json:"accessBundleId,omitempty"`
	AccessBundleName   *string  `json:"accessBundleName,omitempty"`
	VariableID         string   `json:"variableId"`
	Key                string   `json:"key"`
	Scope              *string  `json:"scope,omitempty"`
	Type               *string  `json:"type,omitempty"`
	OauthIssuer        *string  `json:"oauthIssuer,omitempty"`
	OauthTokenEndpoint *string  `json:"oauthTokenEndpoint,omitempty"`
	OauthScopes        []string `json:"oauthScopes,omitempty"`
}

type AgentVaultOauthVariableConnectEventMetadata struct {
	VariableID  string   `json:"variableId"`
	Key         string   `json:"key"`
	Method      string   `json:"method"`
	OauthIssuer string   `json:"oauthIssuer"`
	OauthScopes []string `json:"oauthScopes"`
}

type AgentVaultServiceOauthConnectEventMetadata struct {
	ServiceID   string   `json:"serviceId"`
	Name        string   `json:"name"`
	Method      string   `json:"method"`
	OauthIssuer string   `json:"oauthIssuer"`
	OauthScopes []string `json:"oauthScopes"`
}

type AgentVaultVariableValueViewEventMetadata struct {
	AccessBundleID   *string `json:"accessBundleId,omitempty"`
	AccessBundleName *string `json:"accessBundleName,omitempty"`
	VariableID       string  `json:"variableId"`
	Key              string  `json:"key"`
	Scope            *string `json:"scope,omitempty"`
}

type AgentVaultPersonalValuesSetEventMetadata struct {
	AccessBundleID   *string  `json:"accessBundleId,omitempty"`
	AccessBundleName *string  `json:"accessBundleName,omitempty"`
	ServiceID        string   `json:"serviceId"`
	ServiceName      string   `json:"serviceName"`
	CredentialType   string   `json:"credentialType"`
	Fields           []string `json:"fields"`
	VariableKeys     []string `json:"variableKeys"`
	OauthIssuer      *string  `json:"oauthIssuer,omitempty"`
	OauthScopes      []string `json:"oauthScopes,omitempty"`
}

type AgentVaultPersonalValuesDeleteEventMetadata struct {
	AccessBundleID   *string `json:"accessBundleId,omitempty"`
	AccessBundleName *string `json:"accessBundleName,omitempty"`
	ServiceID        string  `json:"serviceId"`
	ServiceName      string  `json:"serviceName"`
	CredentialType   string  `json:"credentialType"`
}

type AgentVaultSkillCreateEventMetadata struct {
	SkillID   string `json:"skillId"`
	SkillName string `json:"skillName"`
	Version   int    `json:"version"`
	Sha256    string `json:"sha256"`
}

type AgentVaultSkillVersionCreateEventMetadata struct {
	SkillID   string `json:"skillId"`
	SkillName string `json:"skillName"`
	Version   int    `json:"version"`
	Sha256    string `json:"sha256"`
}

type AgentVaultSkillRenameEventMetadata struct {
	SkillID string `json:"skillId"`
	OldName string `json:"oldName"`
	NewName string `json:"newName"`
}

type AgentVaultSkillVersionRestoreEventMetadata struct {
	SkillID             string `json:"skillId"`
	SkillName           string `json:"skillName"`
	Version             int    `json:"version"`
	RestoredFromVersion int    `json:"restoredFromVersion"`
	Sha256              string `json:"sha256"`
}

type AgentVaultSkillVersionViewEventMetadata struct {
	SkillID   string `json:"skillId"`
	SkillName string `json:"skillName"`
	Version   int    `json:"version"`
}

type AgentVaultSkillDeleteEventMetadata struct {
	SkillID            string                                                     `json:"skillId"`
	SkillName          string                                                     `json:"skillName"`
	RemovedFromBundles []AgentVaultSkillDeleteEventMetadataRemovedFromBundlesItem `json:"removedFromBundles"`
}

type AgentVaultSkillDeleteEventMetadataRemovedFromBundlesItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type AgentVaultHookCreateEventMetadata struct {
	HookID   string `json:"hookId"`
	HookName string `json:"hookName"`
	URL      string `json:"url"`
}

type AgentVaultHookUpdateEventMetadata struct {
	HookID         string  `json:"hookId"`
	HookName       string  `json:"hookName"`
	Name           *string `json:"name,omitempty"`
	Description    *string `json:"description,omitempty"`
	URL            *string `json:"url,omitempty"`
	SecretReplaced bool    `json:"secretReplaced"`
}

type AgentVaultHookDeleteEventMetadata struct {
	HookID   string                                          `json:"hookId"`
	HookName string                                          `json:"hookName"`
	URL      string                                          `json:"url"`
	Services []AgentVaultHookDeleteEventMetadataServicesItem `json:"services"`
}

type AgentVaultHookDeleteEventMetadataServicesItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type AgentVaultAccessBundleSkillAddEventMetadata struct {
	SkillID          string `json:"skillId"`
	SkillName        string `json:"skillName"`
	AccessBundleID   string `json:"accessBundleId"`
	AccessBundleName string `json:"accessBundleName"`
}

type AgentVaultAccessBundleSkillRemoveEventMetadata struct {
	SkillID          string `json:"skillId"`
	SkillName        string `json:"skillName"`
	AccessBundleID   string `json:"accessBundleId"`
	AccessBundleName string `json:"accessBundleName"`
}

type AgentVaultAccessBundleServiceAddEventMetadata struct {
	ServiceID        string `json:"serviceId"`
	ServiceName      string `json:"serviceName"`
	AccessBundleID   string `json:"accessBundleId"`
	AccessBundleName string `json:"accessBundleName"`
}

type AgentVaultAccessBundleServiceRemoveEventMetadata struct {
	ServiceID        string `json:"serviceId"`
	ServiceName      string `json:"serviceName"`
	AccessBundleID   string `json:"accessBundleId"`
	AccessBundleName string `json:"accessBundleName"`
}

type AgentVaultSkillsDeliveredEventMetadata struct {
	SessionID           string                                             `json:"sessionId"`
	AccessBundleID      *string                                            `json:"accessBundleId"`
	AccessBundleName    *string                                            `json:"accessBundleName"`
	Skills              []AgentVaultSkillsDeliveredEventMetadataSkillsItem `json:"skills"`
	OnBehalfOfUserID    *string                                            `json:"onBehalfOfUserId,omitempty"`
	OnBehalfOfUserName  *string                                            `json:"onBehalfOfUserName,omitempty"`
	OnBehalfOfUserEmail *string                                            `json:"onBehalfOfUserEmail,omitempty"`
}

type AgentVaultSkillsDeliveredEventMetadataSkillsItem struct {
	SkillID          string  `json:"skillId"`
	SkillName        string  `json:"skillName"`
	Version          int     `json:"version"`
	Sha256           string  `json:"sha256"`
	AccessBundleID   *string `json:"accessBundleId"`
	AccessBundleName *string `json:"accessBundleName"`
	IsInline         bool    `json:"isInline"`
}

type AgentVaultProductMemberAddEventMetadata struct {
	UserID              *string `json:"userId,omitempty"`
	UserName            *string `json:"userName,omitempty"`
	UserEmail           *string `json:"userEmail,omitempty"`
	GroupID             *string `json:"groupId,omitempty"`
	GroupName           *string `json:"groupName,omitempty"`
	MachineIdentityID   *string `json:"machineIdentityId,omitempty"`
	MachineIdentityName *string `json:"machineIdentityName,omitempty"`
	Role                string  `json:"role"`
}

type AgentVaultProductMemberUpdateEventMetadata struct {
	UserID              *string `json:"userId,omitempty"`
	UserName            *string `json:"userName,omitempty"`
	UserEmail           *string `json:"userEmail,omitempty"`
	GroupID             *string `json:"groupId,omitempty"`
	GroupName           *string `json:"groupName,omitempty"`
	MachineIdentityID   *string `json:"machineIdentityId,omitempty"`
	MachineIdentityName *string `json:"machineIdentityName,omitempty"`
	Role                string  `json:"role"`
}

type AgentVaultProductMemberRemoveEventMetadata struct {
	UserID              *string `json:"userId,omitempty"`
	UserName            *string `json:"userName,omitempty"`
	UserEmail           *string `json:"userEmail,omitempty"`
	GroupID             *string `json:"groupId,omitempty"`
	GroupName           *string `json:"groupName,omitempty"`
	MachineIdentityID   *string `json:"machineIdentityId,omitempty"`
	MachineIdentityName *string `json:"machineIdentityName,omitempty"`
}

type AgentVaultAccessBundleMemberAddEventMetadata struct {
	AccessBundleID      string  `json:"accessBundleId"`
	AccessBundleName    string  `json:"accessBundleName"`
	UserID              *string `json:"userId,omitempty"`
	UserName            *string `json:"userName,omitempty"`
	UserEmail           *string `json:"userEmail,omitempty"`
	GroupID             *string `json:"groupId,omitempty"`
	GroupName           *string `json:"groupName,omitempty"`
	MachineIdentityID   *string `json:"machineIdentityId,omitempty"`
	MachineIdentityName *string `json:"machineIdentityName,omitempty"`
}

type AgentVaultAccessBundleMemberRemoveEventMetadata struct {
	AccessBundleID      string  `json:"accessBundleId"`
	AccessBundleName    string  `json:"accessBundleName"`
	UserID              *string `json:"userId,omitempty"`
	UserName            *string `json:"userName,omitempty"`
	UserEmail           *string `json:"userEmail,omitempty"`
	GroupID             *string `json:"groupId,omitempty"`
	GroupName           *string `json:"groupName,omitempty"`
	MachineIdentityID   *string `json:"machineIdentityId,omitempty"`
	MachineIdentityName *string `json:"machineIdentityName,omitempty"`
}

type AgentVaultServiceMemberAddEventMetadata struct {
	ServiceID           string  `json:"serviceId"`
	ServiceName         string  `json:"serviceName"`
	UserID              *string `json:"userId,omitempty"`
	UserName            *string `json:"userName,omitempty"`
	UserEmail           *string `json:"userEmail,omitempty"`
	GroupID             *string `json:"groupId,omitempty"`
	GroupName           *string `json:"groupName,omitempty"`
	MachineIdentityID   *string `json:"machineIdentityId,omitempty"`
	MachineIdentityName *string `json:"machineIdentityName,omitempty"`
}

type AgentVaultServiceMemberRemoveEventMetadata struct {
	ServiceID           string  `json:"serviceId"`
	ServiceName         string  `json:"serviceName"`
	UserID              *string `json:"userId,omitempty"`
	UserName            *string `json:"userName,omitempty"`
	UserEmail           *string `json:"userEmail,omitempty"`
	GroupID             *string `json:"groupId,omitempty"`
	GroupName           *string `json:"groupName,omitempty"`
	MachineIdentityID   *string `json:"machineIdentityId,omitempty"`
	MachineIdentityName *string `json:"machineIdentityName,omitempty"`
}

type AgentVaultSkillMemberAddEventMetadata struct {
	SkillID             string  `json:"skillId"`
	SkillName           string  `json:"skillName"`
	UserID              *string `json:"userId,omitempty"`
	UserName            *string `json:"userName,omitempty"`
	UserEmail           *string `json:"userEmail,omitempty"`
	GroupID             *string `json:"groupId,omitempty"`
	GroupName           *string `json:"groupName,omitempty"`
	MachineIdentityID   *string `json:"machineIdentityId,omitempty"`
	MachineIdentityName *string `json:"machineIdentityName,omitempty"`
}

type AgentVaultSkillMemberRemoveEventMetadata struct {
	SkillID             string  `json:"skillId"`
	SkillName           string  `json:"skillName"`
	UserID              *string `json:"userId,omitempty"`
	UserName            *string `json:"userName,omitempty"`
	UserEmail           *string `json:"userEmail,omitempty"`
	GroupID             *string `json:"groupId,omitempty"`
	GroupName           *string `json:"groupName,omitempty"`
	MachineIdentityID   *string `json:"machineIdentityId,omitempty"`
	MachineIdentityName *string `json:"machineIdentityName,omitempty"`
}

type AgentVaultSessionMintEventMetadata struct {
	SessionID           string                        `json:"sessionId"`
	Label               *string                       `json:"label"`
	Metadata            map[string]string             `json:"metadata,omitempty"`
	AccessBundleID      *string                       `json:"accessBundleId"`
	AccessBundleName    *string                       `json:"accessBundleName"`
	ExpiresAt           *string                       `json:"expiresAt"`
	Skills              []any                         `json:"skills,omitempty"`
	Services            []any                         `json:"services,omitempty"`
	OnBehalfOfUserID    *string                       `json:"onBehalfOfUserId,omitempty"`
	OnBehalfOfUserName  *string                       `json:"onBehalfOfUserName,omitempty"`
	OnBehalfOfUserEmail *string                       `json:"onBehalfOfUserEmail,omitempty"`
	Source              *string                       `json:"source,omitempty"`
	Client              *AgentVaultSessionClientAudit `json:"client,omitempty"`
	McpGatewayName      *string                       `json:"mcpGatewayName,omitempty"`
	PublicURL           *string                       `json:"publicUrl,omitempty"`
}

type AgentVaultSessionClientAudit struct {
	ID   string  `json:"id"`
	Name string  `json:"name"`
	Host *string `json:"host"`
	Key  *string `json:"key"`
}

type AgentVaultSessionUpdateEventMetadata struct {
	SessionID           string                        `json:"sessionId"`
	Label               *string                       `json:"label"`
	PreviousLabel       *string                       `json:"previousLabel"`
	Metadata            map[string]string             `json:"metadata,omitempty"`
	SessionOwner        string                        `json:"sessionOwner"`
	AccessBundleName    *string                       `json:"accessBundleName"`
	Source              *string                       `json:"source,omitempty"`
	Client              *AgentVaultSessionClientAudit `json:"client,omitempty"`
	OnBehalfOfUserID    *string                       `json:"onBehalfOfUserId,omitempty"`
	OnBehalfOfUserName  *string                       `json:"onBehalfOfUserName,omitempty"`
	OnBehalfOfUserEmail *string                       `json:"onBehalfOfUserEmail,omitempty"`
}

type AgentVaultSessionRevokeEventMetadata struct {
	SessionID           string                        `json:"sessionId"`
	Label               *string                       `json:"label"`
	SessionOwner        string                        `json:"sessionOwner"`
	AccessBundleName    *string                       `json:"accessBundleName"`
	RevokedWithToken    *bool                         `json:"revokedWithToken,omitempty"`
	Source              *string                       `json:"source,omitempty"`
	Client              *AgentVaultSessionClientAudit `json:"client,omitempty"`
	OnBehalfOfUserID    *string                       `json:"onBehalfOfUserId,omitempty"`
	OnBehalfOfUserName  *string                       `json:"onBehalfOfUserName,omitempty"`
	OnBehalfOfUserEmail *string                       `json:"onBehalfOfUserEmail,omitempty"`
}

type AgentVaultDelegationSetEventMetadata struct {
	MachineIdentityID   string                                           `json:"machineIdentityId"`
	MachineIdentityName string                                           `json:"machineIdentityName"`
	Scope               string                                           `json:"scope"`
	Users               []AgentVaultDelegationSetEventMetadataUsersItem  `json:"users"`
	Groups              []AgentVaultDelegationSetEventMetadataGroupsItem `json:"groups"`
}

type AgentVaultDelegationSetEventMetadataUsersItem struct {
	UserID   string `json:"userId"`
	UserName string `json:"userName"`
}

type AgentVaultDelegationSetEventMetadataGroupsItem struct {
	GroupID   string `json:"groupId"`
	GroupName string `json:"groupName"`
}

type AgentVaultDelegationDeleteEventMetadata struct {
	MachineIdentityID   string                                              `json:"machineIdentityId"`
	MachineIdentityName string                                              `json:"machineIdentityName"`
	Scope               string                                              `json:"scope"`
	Users               []AgentVaultDelegationDeleteEventMetadataUsersItem  `json:"users"`
	Groups              []AgentVaultDelegationDeleteEventMetadataGroupsItem `json:"groups"`
}

type AgentVaultDelegationDeleteEventMetadataUsersItem struct {
	UserID   string `json:"userId"`
	UserName string `json:"userName"`
}

type AgentVaultDelegationDeleteEventMetadataGroupsItem struct {
	GroupID   string `json:"groupId"`
	GroupName string `json:"groupName"`
}

type CreateProxiedServiceEventMetadata struct {
	ProxiedServiceID   string   `json:"proxiedServiceId"`
	Name               string   `json:"name"`
	HostPattern        string   `json:"hostPattern"`
	SecretKeys         []string `json:"secretKeys"`
	DynamicSecretNames []string `json:"dynamicSecretNames"`
	Environment        string   `json:"environment"`
	SecretPath         string   `json:"secretPath"`
}

type UpdateProxiedServiceEventMetadata struct {
	ProxiedServiceID   string   `json:"proxiedServiceId"`
	Name               string   `json:"name"`
	HostPattern        string   `json:"hostPattern"`
	UpdatedFields      []string `json:"updatedFields"`
	SecretKeys         []string `json:"secretKeys"`
	DynamicSecretNames []string `json:"dynamicSecretNames"`
	Environment        string   `json:"environment"`
	SecretPath         string   `json:"secretPath"`
}

type DeleteProxiedServiceEventMetadata struct {
	ProxiedServiceID string `json:"proxiedServiceId"`
	Name             string `json:"name"`
	Environment      string `json:"environment"`
	SecretPath       string `json:"secretPath"`
}

type SignAgentProxyIntermediateCaEventMetadata struct {
	SerialNumber string `json:"serialNumber"`
	Expiration   string `json:"expiration"`
}

type GetAppConnectionsEventMetadata struct {
	App           *string  `json:"app,omitempty"`
	Count         int      `json:"count"`
	ConnectionIDs []string `json:"connectionIds"`
}

type GetAvailableAppConnectionsDetailsEventMetadata struct {
	App           *string  `json:"app,omitempty"`
	Count         int      `json:"count"`
	ConnectionIDs []string `json:"connectionIds"`
}

type GetAppConnectionEventMetadata struct {
	ConnectionID string `json:"connectionId"`
}

type GetAppConnectionUsageEventMetadata struct {
	ConnectionID string `json:"connectionId"`
}

type MigrateAppConnectionEventMetadata struct {
	ConnectionID string `json:"connectionId"`
}

type CreateAppConnectionEventMetadata struct {
	Name                         string                 `json:"name"`
	Method                       string                 `json:"method"`
	App                          string                 `json:"app"`
	Description                  *string                `json:"description,omitempty"`
	IsPlatformManagedCredentials *bool                  `json:"isPlatformManagedCredentials,omitempty"`
	GatewayID                    *string                `json:"gatewayId,omitempty"`
	GatewayPoolID                *string                `json:"gatewayPoolId,omitempty"`
	IsAutoRotationEnabled        *bool                  `json:"isAutoRotationEnabled,omitempty"`
	Rotation                     *AppConnectionRotation `json:"rotation,omitempty"`
	Configuration                map[string]any         `json:"configuration,omitempty"`
	ConnectionID                 string                 `json:"connectionId"`
}

type AppConnectionRotation struct {
	RotationInterval *int                              `json:"rotationInterval,omitempty"`
	RotateAtUtc      *AppConnectionRotationRotateAtUtc `json:"rotateAtUtc,omitempty"`
}

type AppConnectionRotationRotateAtUtc struct {
	Hours   int `json:"hours"`
	Minutes int `json:"minutes"`
}

type UpdateAppConnectionEventMetadata struct {
	Name                         *string                `json:"name,omitempty"`
	Description                  *string                `json:"description,omitempty"`
	IsPlatformManagedCredentials *bool                  `json:"isPlatformManagedCredentials,omitempty"`
	GatewayID                    *string                `json:"gatewayId,omitempty"`
	GatewayPoolID                *string                `json:"gatewayPoolId,omitempty"`
	IsAutoRotationEnabled        *bool                  `json:"isAutoRotationEnabled,omitempty"`
	Configuration                map[string]any         `json:"configuration,omitempty"`
	ConnectionID                 string                 `json:"connectionId"`
	Rotation                     *AppConnectionRotation `json:"rotation,omitempty"`
	CredentialsUpdated           bool                   `json:"credentialsUpdated"`
}

type DeleteAppConnectionEventMetadata struct {
	ConnectionID string `json:"connectionId"`
}

type RotateAppConnectionCredentialsEventMetadata struct {
	ConnectionID string `json:"connectionId"`
}

type CreateHsmConnectorEventMetadata struct {
	ConnectorID   string  `json:"connectorId"`
	Name          string  `json:"name"`
	GatewayID     *string `json:"gatewayId"`
	GatewayPoolID *string `json:"gatewayPoolId"`
}

type UpdateHsmConnectorEventMetadata struct {
	ConnectorID   string   `json:"connectorId"`
	Name          string   `json:"name"`
	FieldsUpdated []string `json:"fieldsUpdated"`
}

type DeleteHsmConnectorEventMetadata struct {
	ConnectorID string `json:"connectorId"`
	Name        string `json:"name"`
}

type TestHsmConnectorEventMetadata struct {
	ConnectorID string `json:"connectorId"`
	Name        string `json:"name"`
	Ok          bool   `json:"ok"`
	MemberCount int    `json:"memberCount"`
}

type CreateGitHubAppEventMetadata struct {
	GitHubAppID  string  `json:"gitHubAppId"`
	Name         string  `json:"name"`
	AppID        string  `json:"appId"`
	Slug         string  `json:"slug"`
	Owner        *string `json:"owner,omitempty"`
	Host         *string `json:"host,omitempty"`
	InstanceType string  `json:"instanceType"`
	ProjectID    *string `json:"projectId,omitempty"`
}

type DeleteGitHubAppEventMetadata struct {
	GitHubAppID string  `json:"gitHubAppId"`
	Name        string  `json:"name"`
	AppID       string  `json:"appId"`
	Slug        string  `json:"slug"`
	ProjectID   *string `json:"projectId,omitempty"`
}

type SecretApprovalMergeEventMetadata struct {
	MergedBy                  string  `json:"mergedBy"`
	SecretApprovalRequestSlug string  `json:"secretApprovalRequestSlug"`
	SecretApprovalRequestID   string  `json:"secretApprovalRequestId"`
	IsMergedViaBypass         *bool   `json:"isMergedViaBypass,omitempty"`
	BypassReason              *string `json:"bypassReason,omitempty"`
}

type SecretApprovalClosedEventMetadata struct {
	ClosedBy                  string `json:"closedBy"`
	SecretApprovalRequestSlug string `json:"secretApprovalRequestSlug"`
	SecretApprovalRequestID   string `json:"secretApprovalRequestId"`
}

type SecretApprovalReopenedEventMetadata struct {
	ReopenedBy                string `json:"reopenedBy"`
	SecretApprovalRequestSlug string `json:"secretApprovalRequestSlug"`
	SecretApprovalRequestID   string `json:"secretApprovalRequestId"`
}

type SecretApprovalRequestEventMetadata struct {
	CommittedBy               *string                                         `json:"committedBy,omitempty"`
	SecretApprovalRequestSlug string                                          `json:"secretApprovalRequestSlug"`
	SecretApprovalRequestID   string                                          `json:"secretApprovalRequestId"`
	EventType                 string                                          `json:"eventType"`
	SecretKey                 *string                                         `json:"secretKey,omitempty"`
	SecretID                  *string                                         `json:"secretId,omitempty"`
	Secrets                   []SecretApprovalRequestEventMetadataSecretsItem `json:"secrets,omitempty"`
	Environment               string                                          `json:"environment"`
	SecretPath                string                                          `json:"secretPath"`
}

type SecretApprovalRequestEventMetadataSecretsItem struct {
	SecretKey   *string `json:"secretKey,omitempty"`
	SecretID    *string `json:"secretId,omitempty"`
	Environment *string `json:"environment,omitempty"`
	SecretPath  *string `json:"secretPath,omitempty"`
}

type SecretApprovalRequestReviewEventMetadata struct {
	SecretApprovalRequestID string `json:"secretApprovalRequestId"`
	ReviewedBy              string `json:"reviewedBy"`
	Status                  string `json:"status"`
	Comment                 string `json:"comment"`
}

type SecretApprovalRequestAutoApprovalEventMetadata struct {
	SecretApprovalRequestID   string                                                            `json:"secretApprovalRequestId"`
	SecretApprovalRequestSlug string                                                            `json:"secretApprovalRequestSlug"`
	IsApproved                bool                                                              `json:"isApproved"`
	ClosestFailedRuleName     *string                                                           `json:"closestFailedRuleName,omitempty"`
	ClosestFailedRuleReason   *string                                                           `json:"closestFailedRuleReason,omitempty"`
	RuleID                    *string                                                           `json:"ruleId"`
	RuleName                  *string                                                           `json:"ruleName,omitempty"`
	LinkedRecords             []SecretApprovalRequestAutoApprovalEventMetadataLinkedRecordsItem `json:"linkedRecords"`
	Conditions                []string                                                          `json:"conditions"`
}

type SecretApprovalRequestAutoApprovalEventMetadataLinkedRecordsItem struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

type ProjectAccessRequestEventMetadata struct {
	ProjectID      string `json:"projectId"`
	RequesterID    string `json:"requesterId"`
	RequesterEmail string `json:"requesterEmail"`
}

type ProjectAssumePrivilegesEventMetadata struct {
	ProjectID       string `json:"projectId"`
	RequesterID     string `json:"requesterId"`
	RequesterEmail  string `json:"requesterEmail"`
	TargetActorType string `json:"targetActorType"`
	TargetActorID   string `json:"targetActorId"`
	Duration        string `json:"duration"`
}

type ProjectAssumePrivilegesExitEventMetadata struct {
	ProjectID       string `json:"projectId"`
	RequesterID     string `json:"requesterId"`
	RequesterEmail  string `json:"requesterEmail"`
	TargetActorType string `json:"targetActorType"`
	TargetActorID   string `json:"targetActorId"`
}

type ApprovalPolicyCreateEventMetadata struct {
	PolicyType string `json:"policyType"`
	Name       string `json:"name"`
}

type ApprovalPolicyUpdateEventMetadata struct {
	PolicyType string `json:"policyType"`
	PolicyID   string `json:"policyId"`
	Name       string `json:"name"`
}

type ApprovalPolicyDeleteEventMetadata struct {
	PolicyType string `json:"policyType"`
	PolicyID   string `json:"policyId"`
}

type ApprovalPolicyListEventMetadata struct {
	PolicyType string `json:"policyType"`
	Count      int    `json:"count"`
}

type ApprovalPolicyGetEventMetadata struct {
	PolicyType string `json:"policyType"`
	PolicyID   string `json:"policyId"`
	Name       string `json:"name"`
}

type ApprovalRequestGetEventMetadata struct {
	PolicyType           string  `json:"policyType"`
	ApprovalRequestID    string  `json:"approvalRequestId"`
	RequesterName        string  `json:"requesterName"`
	RequesterEmail       string  `json:"requesterEmail"`
	Status               string  `json:"status"`
	CertificateRequestID *string `json:"certificateRequestId,omitempty"`
	CertificateID        *string `json:"certificateId,omitempty"`
	CommonName           *string `json:"commonName,omitempty"`
	ProfileName          *string `json:"profileName,omitempty"`
	SignerID             *string `json:"signerId,omitempty"`
	SignerName           *string `json:"signerName,omitempty"`
}

type ApprovalRequestListEventMetadata struct {
	PolicyType string `json:"policyType"`
	Count      int    `json:"count"`
}

type ApprovalRequestCreateEventMetadata struct {
	PolicyType           string  `json:"policyType"`
	ApprovalRequestID    string  `json:"approvalRequestId"`
	RequesterName        string  `json:"requesterName"`
	RequesterEmail       string  `json:"requesterEmail"`
	Justification        *string `json:"justification,omitempty"`
	RequestDuration      string  `json:"requestDuration"`
	CertificateRequestID *string `json:"certificateRequestId,omitempty"`
	CertificateID        *string `json:"certificateId,omitempty"`
	CommonName           *string `json:"commonName,omitempty"`
	ProfileName          *string `json:"profileName,omitempty"`
	SignerID             *string `json:"signerId,omitempty"`
	SignerName           *string `json:"signerName,omitempty"`
}

type ApprovalRequestApproveEventMetadata struct {
	PolicyType           string  `json:"policyType"`
	ApprovalRequestID    string  `json:"approvalRequestId"`
	RequesterName        string  `json:"requesterName"`
	RequesterEmail       string  `json:"requesterEmail"`
	Comment              *string `json:"comment,omitempty"`
	CertificateRequestID *string `json:"certificateRequestId,omitempty"`
	CertificateID        *string `json:"certificateId,omitempty"`
	CommonName           *string `json:"commonName,omitempty"`
	ProfileName          *string `json:"profileName,omitempty"`
	SignerID             *string `json:"signerId,omitempty"`
	SignerName           *string `json:"signerName,omitempty"`
}

type ApprovalRequestAutoApproveEventMetadata struct {
	PolicyType           string                                                     `json:"policyType"`
	ApprovalRequestID    string                                                     `json:"approvalRequestId"`
	RequesterName        string                                                     `json:"requesterName"`
	RequesterEmail       string                                                     `json:"requesterEmail"`
	RuleID               *string                                                    `json:"ruleId"`
	RuleName             *string                                                    `json:"ruleName,omitempty"`
	LinkedRecords        []ApprovalRequestAutoApproveEventMetadataLinkedRecordsItem `json:"linkedRecords"`
	Conditions           []string                                                   `json:"conditions"`
	CertificateRequestID *string                                                    `json:"certificateRequestId,omitempty"`
	CertificateID        *string                                                    `json:"certificateId,omitempty"`
	CommonName           *string                                                    `json:"commonName,omitempty"`
	ProfileName          *string                                                    `json:"profileName,omitempty"`
	SignerID             *string                                                    `json:"signerId,omitempty"`
	SignerName           *string                                                    `json:"signerName,omitempty"`
}

type ApprovalRequestAutoApproveEventMetadataLinkedRecordsItem struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

type ApprovalRequestRejectEventMetadata struct {
	PolicyType           string  `json:"policyType"`
	ApprovalRequestID    string  `json:"approvalRequestId"`
	RequesterName        string  `json:"requesterName"`
	RequesterEmail       string  `json:"requesterEmail"`
	Comment              *string `json:"comment,omitempty"`
	CertificateRequestID *string `json:"certificateRequestId,omitempty"`
	CertificateID        *string `json:"certificateId,omitempty"`
	CommonName           *string `json:"commonName,omitempty"`
	ProfileName          *string `json:"profileName,omitempty"`
	SignerID             *string `json:"signerId,omitempty"`
	SignerName           *string `json:"signerName,omitempty"`
}

type ApprovalRequestCancelEventMetadata struct {
	PolicyType           string  `json:"policyType"`
	ApprovalRequestID    string  `json:"approvalRequestId"`
	RequesterName        string  `json:"requesterName"`
	RequesterEmail       string  `json:"requesterEmail"`
	Reason               *string `json:"reason,omitempty"`
	CertificateRequestID *string `json:"certificateRequestId,omitempty"`
	CertificateID        *string `json:"certificateId,omitempty"`
	CommonName           *string `json:"commonName,omitempty"`
	ProfileName          *string `json:"profileName,omitempty"`
	SignerID             *string `json:"signerId,omitempty"`
	SignerName           *string `json:"signerName,omitempty"`
}

type ApprovalRequestGrantListEventMetadata struct {
	PolicyType string `json:"policyType"`
	Count      int    `json:"count"`
}

type ApprovalRequestGrantGetEventMetadata struct {
	PolicyType string `json:"policyType"`
	GrantID    string `json:"grantId"`
	Status     string `json:"status"`
}

type ApprovalRequestGrantRevokeEventMetadata struct {
	PolicyType       string  `json:"policyType"`
	GrantID          string  `json:"grantId"`
	RevocationReason *string `json:"revocationReason,omitempty"`
}

type AccessApprovalRequestCreateEventMetadata struct {
	RequestID      string  `json:"requestId"`
	PolicyID       string  `json:"policyId"`
	IsTemporary    bool    `json:"isTemporary"`
	TemporaryRange *string `json:"temporaryRange,omitempty"`
	Permissions    any     `json:"permissions"`
	Note           *string `json:"note,omitempty"`
}

type AccessApprovalRequestReviewEventMetadata struct {
	RequestID    string  `json:"requestId"`
	PolicyID     string  `json:"policyId"`
	ReviewStatus string  `json:"reviewStatus"`
	IsBypass     *bool   `json:"isBypass,omitempty"`
	BypassReason *string `json:"bypassReason,omitempty"`
}

type AccessApprovalRequestRevokeEventMetadata struct {
	RequestID         string `json:"requestId"`
	RequestedByUserID string `json:"requestedByUserId"`
	PolicyID          string `json:"policyId"`
}

type AccessApprovalRequestDelegatedDispatchRetryEventMetadata struct {
	RequestID             string `json:"requestId"`
	RequestedByUserID     string `json:"requestedByUserId"`
	RequestedByUserName   string `json:"requestedByUserName"`
	RequestedByUserEmail  string `json:"requestedByUserEmail"`
	PolicyID              string `json:"policyId"`
	PolicyName            string `json:"policyName"`
	Environment           string `json:"environment"`
	SecretPath            string `json:"secretPath"`
	DelegatedApprovalType string `json:"delegatedApprovalType"`
}

type AccessApprovalRequestDelegatedDecisionEventMetadata struct {
	RequestID                  string   `json:"requestId"`
	PolicyID                   string   `json:"policyId"`
	PolicyName                 *string  `json:"policyName,omitempty"`
	DelegatedApprovalType      string   `json:"delegatedApprovalType"`
	DelegatedProviderRequestID string   `json:"delegatedProviderRequestId"`
	ProviderRecordNumber       *string  `json:"providerRecordNumber,omitempty"`
	Permissions                []string `json:"permissions,omitempty"`
	Outcome                    string   `json:"outcome"`
	Decision                   *string  `json:"decision,omitempty"`
	ApprovedBy                 []string `json:"approvedBy,omitempty"`
	DecidedAt                  *string  `json:"decidedAt,omitempty"`
	DecisionNotes              *string  `json:"decisionNotes,omitempty"`
	Reason                     *string  `json:"reason,omitempty"`
}

type AccessApprovalRequestCancelEventMetadata struct {
	RequestID            string `json:"requestId"`
	RequestedByUserID    string `json:"requestedByUserId"`
	RequestedByUserName  string `json:"requestedByUserName"`
	RequestedByUserEmail string `json:"requestedByUserEmail"`
	PolicyID             string `json:"policyId"`
	PolicyName           string `json:"policyName"`
	Environment          string `json:"environment"`
	SecretPath           string `json:"secretPath"`
}

type AccessApprovalRequestUpdateEventMetadata struct {
	RequestID      string `json:"requestId"`
	PolicyID       string `json:"policyId"`
	TemporaryRange string `json:"temporaryRange"`
	EditNote       string `json:"editNote"`
}

type RegisterKmipServerEventMetadata struct {
	ServerCertificateSerialNumber string `json:"serverCertificateSerialNumber"`
	HostnamesOrIPs                string `json:"hostnamesOrIps"`
	CommonName                    string `json:"commonName"`
	KeyAlgorithm                  string `json:"keyAlgorithm"`
	TTL                           string `json:"ttl"`
}

type KmipServerConnectEventMetadata struct {
	ServerCertificateSerialNumber string `json:"serverCertificateSerialNumber"`
	HostnamesOrIPs                string `json:"hostnamesOrIps"`
	CommonName                    string `json:"commonName"`
	KeyAlgorithm                  string `json:"keyAlgorithm"`
	TTL                           string `json:"ttl"`
}

type GatewayCreateEventMetadata struct {
	GatewayID string `json:"gatewayId"`
	Name      string `json:"name"`
}

type GatewayUpdateEventMetadata struct {
	GatewayID    string `json:"gatewayId"`
	Name         string `json:"name"`
	PreviousName string `json:"previousName"`
}

type GatewayDeleteEventMetadata struct {
	GatewayID string `json:"gatewayId"`
	Name      string `json:"name"`
}

type GatewayEnrollmentTokenCreateEventMetadata struct {
	TokenID string `json:"tokenId"`
	Name    string `json:"name"`
}

type GatewayEnrollEventMetadata struct {
	GatewayID string `json:"gatewayId"`
	Name      string `json:"name"`
}

type GatewayConnectEventMetadata struct {
	GatewayID     string   `json:"gatewayId"`
	Name          string   `json:"name"`
	Transports    []string `json:"transports"`
	DirectAddress *string  `json:"directAddress,omitempty"`
	RelayName     *string  `json:"relayName,omitempty"`
}

type ResourceAuthMethodLoginEventMetadata struct {
	ResourceType                 string  `json:"resourceType"`
	ResourceID                   string  `json:"resourceId"`
	ResourceName                 *string `json:"resourceName,omitempty"`
	Method                       string  `json:"method"`
	MethodConfigID               string  `json:"methodConfigId"`
	PrincipalArn                 *string `json:"principalArn,omitempty"`
	AccountID                    *string `json:"accountId,omitempty"`
	EnrollmentTokenID            *string `json:"enrollmentTokenId,omitempty"`
	KubernetesNamespace          *string `json:"kubernetesNamespace,omitempty"`
	KubernetesServiceAccountName *string `json:"kubernetesServiceAccountName,omitempty"`
	GcpServiceAccountEmail       *string `json:"gcpServiceAccountEmail,omitempty"`
	GcpProjectID                 *string `json:"gcpProjectId,omitempty"`
	GcpZone                      *string `json:"gcpZone,omitempty"`
}

type ResourceAuthMethodLoginFailedEventMetadata struct {
	ResourceType                 string  `json:"resourceType"`
	ResourceID                   string  `json:"resourceId"`
	ResourceName                 *string `json:"resourceName,omitempty"`
	Method                       string  `json:"method"`
	ReasonCode                   string  `json:"reasonCode"`
	Message                      string  `json:"message"`
	PrincipalArn                 *string `json:"principalArn,omitempty"`
	AccountID                    *string `json:"accountId,omitempty"`
	KubernetesNamespace          *string `json:"kubernetesNamespace,omitempty"`
	KubernetesServiceAccountName *string `json:"kubernetesServiceAccountName,omitempty"`
	GcpServiceAccountEmail       *string `json:"gcpServiceAccountEmail,omitempty"`
	GcpProjectID                 *string `json:"gcpProjectId,omitempty"`
	GcpZone                      *string `json:"gcpZone,omitempty"`
}

type ResourceAuthMethodCreateEventMetadata struct {
	ResourceType           string  `json:"resourceType"`
	ResourceID             string  `json:"resourceId"`
	ResourceName           *string `json:"resourceName,omitempty"`
	Method                 string  `json:"method"`
	MethodConfigID         string  `json:"methodConfigId"`
	AllowedPrincipalArns   *string `json:"allowedPrincipalArns,omitempty"`
	AllowedAccountIDs      *string `json:"allowedAccountIds,omitempty"`
	KubernetesHost         *string `json:"kubernetesHost,omitempty"`
	AllowedNamespaces      *string `json:"allowedNamespaces,omitempty"`
	AllowedNames           *string `json:"allowedNames,omitempty"`
	AllowedAudience        *string `json:"allowedAudience,omitempty"`
	GcpAuthType            *string `json:"gcpAuthType,omitempty"`
	AllowedServiceAccounts *string `json:"allowedServiceAccounts,omitempty"`
	AllowedProjects        *string `json:"allowedProjects,omitempty"`
	AllowedZones           *string `json:"allowedZones,omitempty"`
}

type ResourceAuthMethodUpdateEventMetadata struct {
	ResourceType           string  `json:"resourceType"`
	ResourceID             string  `json:"resourceId"`
	ResourceName           *string `json:"resourceName,omitempty"`
	Method                 string  `json:"method"`
	MethodConfigID         string  `json:"methodConfigId"`
	AllowedPrincipalArns   *string `json:"allowedPrincipalArns,omitempty"`
	AllowedAccountIDs      *string `json:"allowedAccountIds,omitempty"`
	KubernetesHost         *string `json:"kubernetesHost,omitempty"`
	AllowedNamespaces      *string `json:"allowedNamespaces,omitempty"`
	AllowedNames           *string `json:"allowedNames,omitempty"`
	AllowedAudience        *string `json:"allowedAudience,omitempty"`
	GcpAuthType            *string `json:"gcpAuthType,omitempty"`
	AllowedServiceAccounts *string `json:"allowedServiceAccounts,omitempty"`
	AllowedProjects        *string `json:"allowedProjects,omitempty"`
	AllowedZones           *string `json:"allowedZones,omitempty"`
}

type ResourceAuthMethodRevokeEventMetadata struct {
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	Method       string `json:"method"`
	ResourceName string `json:"resourceName"`
}

type RelayCreateEventMetadata struct {
	RelayID string `json:"relayId"`
	Name    string `json:"name"`
}

type RelayUpdateEventMetadata struct {
	RelayID string `json:"relayId"`
	Name    string `json:"name"`
	Host    string `json:"host"`
}

type RelayDeleteEventMetadata struct {
	RelayID string `json:"relayId"`
	Name    string `json:"name"`
}

type RelayEnrollmentTokenCreateEventMetadata struct {
	TokenID string `json:"tokenId"`
	Name    string `json:"name"`
}

type KmipServerCreateEventMetadata struct {
	KmipServerID string `json:"kmipServerId"`
	Name         string `json:"name"`
}

type KmipServerUpdateEventMetadata struct {
	KmipServerID string `json:"kmipServerId"`
	Name         string `json:"name"`
}

type KmipServerDeleteEventMetadata struct {
	KmipServerID string `json:"kmipServerId"`
	Name         string `json:"name"`
}

type KmipServerEnrollmentTokenCreateEventMetadata struct {
	TokenID string `json:"tokenId"`
	Name    string `json:"name"`
}

type GatewayPoolCreateEventMetadata struct {
	PoolID string `json:"poolId"`
	Name   string `json:"name"`
}

type GatewayPoolUpdateEventMetadata struct {
	PoolID string `json:"poolId"`
	Name   string `json:"name"`
}

type GatewayPoolDeleteEventMetadata struct {
	PoolID string `json:"poolId"`
	Name   string `json:"name"`
}

type GatewayPoolAddMemberEventMetadata struct {
	PoolID      string `json:"poolId"`
	PoolName    string `json:"poolName"`
	GatewayID   string `json:"gatewayId"`
	GatewayName string `json:"gatewayName"`
}

type GatewayPoolRemoveMemberEventMetadata struct {
	PoolID      string `json:"poolId"`
	PoolName    string `json:"poolName"`
	GatewayID   string `json:"gatewayId"`
	GatewayName string `json:"gatewayName"`
}

type IacStateImportEventMetadata struct {
	StackID                string  `json:"stackId"`
	StackName              string  `json:"stackName"`
	StateVersionID         string  `json:"stateVersionId"`
	Version                int     `json:"version"`
	ReplacedStateVersionID *string `json:"replacedStateVersionId"`
	ReplacedVersion        *int    `json:"replacedVersion"`
	Lineage                string  `json:"lineage"`
	ResourceCount          int     `json:"resourceCount"`
	SizeBytes              int     `json:"sizeBytes"`
	Checksum               string  `json:"checksum"`
}

type IacStackDeleteEventMetadata struct {
	StackID               string  `json:"stackId"`
	StackName             string  `json:"stackName"`
	CurrentStateVersionID *string `json:"currentStateVersionId"`
	CurrentStateVersion   *int    `json:"currentStateVersion"`
}

type AddTrustedIPEventMetadata struct {
	TrustedIPID string `json:"trustedIpId"`
	IPAddress   string `json:"ipAddress"`
	Prefix      *int   `json:"prefix,omitempty"`
}

type UpdateTrustedIPEventMetadata struct {
	TrustedIPID string `json:"trustedIpId"`
	IPAddress   string `json:"ipAddress"`
	Prefix      *int   `json:"prefix,omitempty"`
}

type DeleteTrustedIPEventMetadata struct {
	TrustedIPID string `json:"trustedIpId"`
	IPAddress   string `json:"ipAddress"`
	Prefix      *int   `json:"prefix,omitempty"`
}

type CreateServiceTokenEventMetadata struct {
	Name   string                                      `json:"name"`
	Scopes []CreateServiceTokenEventMetadataScopesItem `json:"scopes"`
}

type CreateServiceTokenEventMetadataScopesItem struct {
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
}

type DeleteServiceTokenEventMetadata struct {
	Name   string                                      `json:"name"`
	Scopes []DeleteServiceTokenEventMetadataScopesItem `json:"scopes"`
}

type DeleteServiceTokenEventMetadataScopesItem struct {
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
}

type CreateIdentityEventMetadata struct {
	IdentityID          string                                    `json:"identityId"`
	Name                string                                    `json:"name"`
	HasDeleteProtection bool                                      `json:"hasDeleteProtection"`
	IsDisabled          *bool                                     `json:"isDisabled,omitempty"`
	Metadata            []CreateIdentityEventMetadataMetadataItem `json:"metadata,omitempty"`
	Roles               []any                                     `json:"roles,omitempty"`
}

type CreateIdentityEventMetadataMetadataItem struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type UpdateIdentityEventMetadata struct {
	IdentityID          string                                    `json:"identityId"`
	Name                *string                                   `json:"name,omitempty"`
	HasDeleteProtection *bool                                     `json:"hasDeleteProtection,omitempty"`
	IsDisabled          *bool                                     `json:"isDisabled,omitempty"`
	Metadata            []UpdateIdentityEventMetadataMetadataItem `json:"metadata,omitempty"`
}

type UpdateIdentityEventMetadataMetadataItem struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type DeleteIdentityEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type CreateIdentityOrgMembershipEventMetadata struct {
	IdentityID string `json:"identityId"`
	Roles      any    `json:"roles"`
}

type UpdateIdentityOrgMembershipEventMetadata struct {
	IdentityID string `json:"identityId"`
	Roles      any    `json:"roles,omitempty"`
}

type DeleteIdentityOrgMembershipEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type CreateIdentityProjectMembershipEventMetadata struct {
	IdentityID string `json:"identityId"`
	Roles      any    `json:"roles"`
}

type UpdateIdentityProjectMembershipEventMetadata struct {
	IdentityID string `json:"identityId"`
	Roles      any    `json:"roles,omitempty"`
}

type DeleteIdentityProjectMembershipEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type GetProjectIdentityPermissionAuditEventMetadata struct {
	TargetIdentityID string `json:"targetIdentityId"`
}

type AddIdentityToGroupEventMetadata struct {
	GroupID    string `json:"groupId"`
	GroupName  string `json:"groupName"`
	IdentityID string `json:"identityId"`
}

type RemoveIdentityFromGroupEventMetadata struct {
	GroupID    string `json:"groupId"`
	GroupName  string `json:"groupName"`
	IdentityID string `json:"identityId"`
}

type LoginIdentityUniversalAuthEventMetadata struct {
	IdentityID              string `json:"identityId"`
	IdentityUniversalAuthID string `json:"identityUniversalAuthId"`
	ClientSecretID          string `json:"clientSecretId"`
	IdentityAccessTokenID   string `json:"identityAccessTokenId"`
}

type LoginIdentityUniversalAuthFailedEventMetadata struct {
	ClientID   string  `json:"clientId"`
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type MachineIdentityAuthTemplateCreateEventMetadata struct {
	TemplateID string `json:"templateId"`
	Name       string `json:"name"`
}

type MachineIdentityAuthTemplateUpdateEventMetadata struct {
	TemplateID string `json:"templateId"`
	Name       string `json:"name"`
}

type MachineIdentityAuthTemplateDeleteEventMetadata struct {
	TemplateID string `json:"templateId"`
	Name       string `json:"name"`
}

type AddIdentityUniversalAuthEventMetadata struct {
	IdentityID                 string      `json:"identityId"`
	ClientSecretTrustedIPs     []TrustedIp `json:"clientSecretTrustedIps"`
	AccessTokenTTL             int         `json:"accessTokenTTL"`
	AccessTokenMaxTTL          int         `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit    int         `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs      []TrustedIp `json:"accessTokenTrustedIps"`
	LockoutEnabled             bool        `json:"lockoutEnabled"`
	LockoutThreshold           int         `json:"lockoutThreshold"`
	LockoutDurationSeconds     int         `json:"lockoutDurationSeconds"`
	LockoutCounterResetSeconds int         `json:"lockoutCounterResetSeconds"`
}

type TrustedIp struct {
	IPAddress string `json:"ipAddress"`
	Type      string `json:"type"`
	Prefix    int    `json:"prefix"`
}

type UpdateIdentityUniversalAuthEventMetadata struct {
	IdentityID                 string      `json:"identityId"`
	ClientSecretTrustedIPs     []TrustedIp `json:"clientSecretTrustedIps,omitempty"`
	AccessTokenTTL             *int        `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL          *int        `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit    *int        `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs      []TrustedIp `json:"accessTokenTrustedIps,omitempty"`
	LockoutEnabled             *bool       `json:"lockoutEnabled,omitempty"`
	LockoutThreshold           *int        `json:"lockoutThreshold,omitempty"`
	LockoutDurationSeconds     *int        `json:"lockoutDurationSeconds,omitempty"`
	LockoutCounterResetSeconds *int        `json:"lockoutCounterResetSeconds,omitempty"`
}

type GetIdentityUniversalAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type DeleteIdentityUniversalAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type CreateTokenIdentityTokenAuthEventMetadata struct {
	IdentityID            string `json:"identityId"`
	IdentityAccessTokenID string `json:"identityAccessTokenId"`
}

type UpdateTokenIdentityTokenAuthEventMetadata struct {
	IdentityID string  `json:"identityId"`
	TokenID    string  `json:"tokenId"`
	Name       *string `json:"name,omitempty"`
}

type GetTokensIdentityTokenAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type GetTokenIdentityTokenAuthEventMetadata struct {
	IdentityID   string `json:"identityId"`
	IdentityName string `json:"identityName"`
	TokenID      string `json:"tokenId"`
}

type AddIdentityTokenAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	AccessTokenTTL          int         `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int         `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int         `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps"`
}

type UpdateIdentityTokenAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	AccessTokenTTL          *int        `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL       *int        `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit *int        `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps,omitempty"`
}

type GetIdentityTokenAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type DeleteIdentityTokenAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type LoginIdentityKubernetesAuthEventMetadata struct {
	IdentityID               string `json:"identityId"`
	IdentityKubernetesAuthID string `json:"identityKubernetesAuthId"`
	IdentityAccessTokenID    string `json:"identityAccessTokenId"`
}

type LoginIdentityKubernetesAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentityKubernetesAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	TemplateID              *string     `json:"templateId,omitempty"`
	KubernetesHost          string      `json:"kubernetesHost"`
	AllowedNamespaces       string      `json:"allowedNamespaces"`
	AllowedNames            string      `json:"allowedNames"`
	AccessTokenTTL          int         `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int         `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int         `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps"`
}

type DeleteIdentityKubernetesAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type UpdateIdentityKubernetesAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	IdentityName            *string     `json:"identityName,omitempty"`
	KubernetesHost          *string     `json:"kubernetesHost,omitempty"`
	AllowedNamespaces       *string     `json:"allowedNamespaces,omitempty"`
	AllowedNames            *string     `json:"allowedNames,omitempty"`
	AccessTokenTTL          *int        `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL       *int        `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit *int        `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps,omitempty"`
	TemplateID              *string     `json:"templateId,omitempty"`
	TemplateName            *string     `json:"templateName,omitempty"`
}

type GetIdentityKubernetesAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type CreateIdentityUniversalAuthClientSecretEventMetadata struct {
	IdentityID     string `json:"identityId"`
	ClientSecretID string `json:"clientSecretId"`
}

type GetIdentityUniversalAuthClientSecretsEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type GetIdentityUniversalAuthClientSecretByIdEventMetadata struct {
	IdentityID     string `json:"identityId"`
	ClientSecretID string `json:"clientSecretId"`
}

type RevokeIdentityUniversalAuthClientSecretEventMetadata struct {
	IdentityID     string `json:"identityId"`
	ClientSecretID string `json:"clientSecretId"`
}

type ClearIdentityUniversalAuthLockoutsEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type LoginIdentityGcpAuthEventMetadata struct {
	IdentityID            string `json:"identityId"`
	IdentityGcpAuthID     string `json:"identityGcpAuthId"`
	IdentityAccessTokenID string `json:"identityAccessTokenId"`
}

type LoginIdentityGcpAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentityGcpAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	Type                    string      `json:"type"`
	AllowedServiceAccounts  *string     `json:"allowedServiceAccounts,omitempty"`
	AllowedProjects         *string     `json:"allowedProjects,omitempty"`
	AllowedZones            *string     `json:"allowedZones,omitempty"`
	AccessTokenTTL          int         `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int         `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int         `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps"`
}

type DeleteIdentityGcpAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type UpdateIdentityGcpAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	Type                    *string     `json:"type,omitempty"`
	AllowedServiceAccounts  *string     `json:"allowedServiceAccounts,omitempty"`
	AllowedProjects         *string     `json:"allowedProjects,omitempty"`
	AllowedZones            *string     `json:"allowedZones,omitempty"`
	AccessTokenTTL          *int        `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL       *int        `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit *int        `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps,omitempty"`
}

type GetIdentityGcpAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type LoginIdentityAwsAuthEventMetadata struct {
	IdentityID            string `json:"identityId"`
	IdentityAwsAuthID     string `json:"identityAwsAuthId"`
	IdentityAccessTokenID string `json:"identityAccessTokenId"`
}

type LoginIdentityAwsAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentityAwsAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	StsEndpoint             string      `json:"stsEndpoint"`
	AllowedPrincipalArns    string      `json:"allowedPrincipalArns"`
	AllowedAccountIDs       string      `json:"allowedAccountIds"`
	AccessTokenTTL          int         `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int         `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int         `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps"`
}

type DeleteIdentityAwsAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type UpdateIdentityAwsAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	StsEndpoint             *string     `json:"stsEndpoint,omitempty"`
	AllowedPrincipalArns    *string     `json:"allowedPrincipalArns,omitempty"`
	AllowedAccountIDs       *string     `json:"allowedAccountIds,omitempty"`
	AccessTokenTTL          *int        `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL       *int        `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit *int        `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps,omitempty"`
}

type GetIdentityAwsAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type LoginIdentityAliCloudAuthEventMetadata struct {
	IdentityID             string `json:"identityId"`
	IdentityAliCloudAuthID string `json:"identityAliCloudAuthId"`
	IdentityAccessTokenID  string `json:"identityAccessTokenId"`
}

type LoginIdentityAliCloudAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentityAliCloudAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	AllowedArns             string      `json:"allowedArns"`
	AccessTokenTTL          int         `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int         `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int         `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps"`
}

type DeleteIdentityAliCloudAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type UpdateIdentityAliCloudAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	AllowedArns             string      `json:"allowedArns"`
	AccessTokenTTL          *int        `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL       *int        `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit *int        `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps,omitempty"`
}

type GetIdentityAliCloudAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type LoginIdentityOciAuthEventMetadata struct {
	IdentityID            string `json:"identityId"`
	IdentityOciAuthID     string `json:"identityOciAuthId"`
	IdentityAccessTokenID string `json:"identityAccessTokenId"`
}

type LoginIdentityOciAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentityOciAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	TenancyOcid             string      `json:"tenancyOcid"`
	AllowedUsernames        *string     `json:"allowedUsernames"`
	AccessTokenTTL          int         `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int         `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int         `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps"`
}

type DeleteIdentityOciAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type UpdateIdentityOciAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	TenancyOcid             *string     `json:"tenancyOcid,omitempty"`
	AllowedUsernames        *string     `json:"allowedUsernames"`
	AccessTokenTTL          *int        `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL       *int        `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit *int        `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps,omitempty"`
}

type GetIdentityOciAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type LoginIdentityAzureAuthEventMetadata struct {
	IdentityID            string `json:"identityId"`
	IdentityAzureAuthID   string `json:"identityAzureAuthId"`
	IdentityAccessTokenID string `json:"identityAccessTokenId"`
}

type LoginIdentityAzureAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentityAzureAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	TenantID                string      `json:"tenantId"`
	Resource                string      `json:"resource"`
	AccessTokenTTL          int         `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int         `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int         `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps"`
}

type DeleteIdentityAzureAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type UpdateIdentityAzureAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	TenantID                *string     `json:"tenantId,omitempty"`
	Resource                *string     `json:"resource,omitempty"`
	AccessTokenTTL          *int        `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL       *int        `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit *int        `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps,omitempty"`
}

type GetIdentityAzureAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type LoginIdentityLdapAuthEventMetadata struct {
	IdentityID   string  `json:"identityId"`
	LdapUsername string  `json:"ldapUsername"`
	LdapEmail    *string `json:"ldapEmail,omitempty"`
}

type LoginIdentityLdapAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentityLdapAuthEventMetadata struct {
	IdentityID                 string         `json:"identityId"`
	AccessTokenTTL             *int           `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL          *int           `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit    *int           `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs      []TrustedIp    `json:"accessTokenTrustedIps,omitempty"`
	AllowedFields              []AllowedField `json:"allowedFields,omitempty"`
	URL                        string         `json:"url"`
	TemplateID                 *string        `json:"templateId,omitempty"`
	LockoutEnabled             bool           `json:"lockoutEnabled"`
	LockoutThreshold           int            `json:"lockoutThreshold"`
	LockoutDurationSeconds     int            `json:"lockoutDurationSeconds"`
	LockoutCounterResetSeconds int            `json:"lockoutCounterResetSeconds"`
}

type AllowedField struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type UpdateIdentityLdapAuthEventMetadata struct {
	IdentityID                 string         `json:"identityId"`
	IdentityName               *string        `json:"identityName,omitempty"`
	AccessTokenTTL             *int           `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL          *int           `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit    *int           `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs      []TrustedIp    `json:"accessTokenTrustedIps,omitempty"`
	AllowedFields              []AllowedField `json:"allowedFields,omitempty"`
	URL                        *string        `json:"url,omitempty"`
	TemplateID                 *string        `json:"templateId,omitempty"`
	TemplateName               *string        `json:"templateName,omitempty"`
	LockoutEnabled             *bool          `json:"lockoutEnabled,omitempty"`
	LockoutThreshold           *int           `json:"lockoutThreshold,omitempty"`
	LockoutDurationSeconds     *int           `json:"lockoutDurationSeconds,omitempty"`
	LockoutCounterResetSeconds *int           `json:"lockoutCounterResetSeconds,omitempty"`
}

type GetIdentityLdapAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type RevokeIdentityLdapAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type ClearIdentityLdapAuthLockoutsEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type LoginIdentityOidcAuthEventMetadata struct {
	IdentityID            string         `json:"identityId"`
	IdentityOidcAuthID    string         `json:"identityOidcAuthId"`
	IdentityAccessTokenID string         `json:"identityAccessTokenId"`
	OidcClaimsReceived    map[string]any `json:"oidcClaimsReceived"`
}

type LoginIdentityOidcAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentityOidcAuthEventMetadata struct {
	IdentityID              string            `json:"identityId"`
	TemplateID              *string           `json:"templateId,omitempty"`
	TemplateName            *string           `json:"templateName,omitempty"`
	OidcDiscoveryURL        string            `json:"oidcDiscoveryUrl"`
	CACert                  string            `json:"caCert"`
	BoundIssuer             string            `json:"boundIssuer"`
	BoundAudiences          string            `json:"boundAudiences"`
	BoundClaims             map[string]string `json:"boundClaims"`
	ClaimMetadataMapping    map[string]string `json:"claimMetadataMapping"`
	BoundSubject            string            `json:"boundSubject"`
	AccessTokenTTL          int               `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int               `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int               `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []TrustedIp       `json:"accessTokenTrustedIps"`
}

type DeleteIdentityOidcAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type UpdateIdentityOidcAuthEventMetadata struct {
	IdentityID              string            `json:"identityId"`
	IdentityName            *string           `json:"identityName,omitempty"`
	TemplateID              *string           `json:"templateId,omitempty"`
	TemplateName            *string           `json:"templateName,omitempty"`
	OidcDiscoveryURL        *string           `json:"oidcDiscoveryUrl,omitempty"`
	CACert                  *string           `json:"caCert,omitempty"`
	BoundIssuer             *string           `json:"boundIssuer,omitempty"`
	BoundAudiences          *string           `json:"boundAudiences,omitempty"`
	BoundClaims             map[string]string `json:"boundClaims,omitempty"`
	ClaimMetadataMapping    map[string]string `json:"claimMetadataMapping,omitempty"`
	BoundSubject            *string           `json:"boundSubject,omitempty"`
	AccessTokenTTL          *int              `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL       *int              `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit *int              `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs   []TrustedIp       `json:"accessTokenTrustedIps,omitempty"`
}

type GetIdentityOidcAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type LoginIdentityJwtAuthEventMetadata struct {
	IdentityID            string `json:"identityId"`
	IdentityJWTAuthID     string `json:"identityJwtAuthId"`
	IdentityAccessTokenID string `json:"identityAccessTokenId"`
}

type LoginIdentityJwtAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentityJwtAuthEventMetadata struct {
	IdentityID              string            `json:"identityId"`
	ConfigurationType       string            `json:"configurationType"`
	JwksURL                 *string           `json:"jwksUrl,omitempty"`
	JwksCACert              string            `json:"jwksCaCert"`
	PublicKeys              []string          `json:"publicKeys"`
	BoundIssuer             string            `json:"boundIssuer"`
	BoundAudiences          string            `json:"boundAudiences"`
	BoundClaims             map[string]string `json:"boundClaims"`
	BoundSubject            string            `json:"boundSubject"`
	AccessTokenTTL          int               `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int               `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int               `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []TrustedIp       `json:"accessTokenTrustedIps"`
}

type UpdateIdentityJwtAuthEventMetadata struct {
	IdentityID              string            `json:"identityId"`
	ConfigurationType       *string           `json:"configurationType,omitempty"`
	JwksURL                 *string           `json:"jwksUrl,omitempty"`
	JwksCACert              *string           `json:"jwksCaCert,omitempty"`
	PublicKeys              []string          `json:"publicKeys,omitempty"`
	BoundIssuer             *string           `json:"boundIssuer,omitempty"`
	BoundAudiences          *string           `json:"boundAudiences,omitempty"`
	BoundClaims             map[string]string `json:"boundClaims,omitempty"`
	BoundSubject            *string           `json:"boundSubject,omitempty"`
	AccessTokenTTL          *int              `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL       *int              `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit *int              `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs   []TrustedIp       `json:"accessTokenTrustedIps,omitempty"`
}

type DeleteIdentityJwtAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type GetIdentityJwtAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type LoginIdentitySpiffeAuthEventMetadata struct {
	IdentityID            string `json:"identityId"`
	IdentitySpiffeAuthID  string `json:"identitySpiffeAuthId"`
	IdentityAccessTokenID string `json:"identityAccessTokenId"`
}

type LoginIdentitySpiffeAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentitySpiffeAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	TrustDomain             string      `json:"trustDomain"`
	AllowedSpiffeIDs        string      `json:"allowedSpiffeIds"`
	AllowedAudiences        string      `json:"allowedAudiences"`
	ConfigurationType       string      `json:"configurationType"`
	AccessTokenTTL          int         `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int         `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int         `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps"`
}

type UpdateIdentitySpiffeAuthEventMetadata struct {
	IdentityID              string      `json:"identityId"`
	TrustDomain             *string     `json:"trustDomain,omitempty"`
	AllowedSpiffeIDs        *string     `json:"allowedSpiffeIds,omitempty"`
	AllowedAudiences        *string     `json:"allowedAudiences,omitempty"`
	ConfigurationType       *string     `json:"configurationType,omitempty"`
	AccessTokenTTL          *int        `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL       *int        `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit *int        `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs   []TrustedIp `json:"accessTokenTrustedIps,omitempty"`
}

type DeleteIdentitySpiffeAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type GetIdentitySpiffeAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type RefreshIdentitySpiffeAuthBundleEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type CreateKmsEventMetadata struct {
	KmsID       string  `json:"kmsId"`
	Provider    string  `json:"provider"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
}

type DeleteKmsEventMetadata struct {
	KmsID string `json:"kmsId"`
	Name  string `json:"name"`
}

type UpdateKmsEventMetadata struct {
	KmsID       string  `json:"kmsId"`
	Provider    string  `json:"provider"`
	Name        *string `json:"name,omitempty"`
	Description *string `json:"description,omitempty"`
}

type GetKmsEventMetadata struct {
	KmsID string `json:"kmsId"`
	Name  string `json:"name"`
}

type UpdateProjectKmsEventMetadata struct {
	SecretManagerKmsKey UpdateProjectKmsEventMetadataSecretManagerKmsKey `json:"secretManagerKmsKey"`
}

type UpdateProjectKmsEventMetadataSecretManagerKmsKey struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type CreateCmekEventMetadata struct {
	KeyID                string  `json:"keyId"`
	Name                 string  `json:"name"`
	Description          *string `json:"description,omitempty"`
	EncryptionAlgorithm  string  `json:"encryptionAlgorithm"`
	IsExportable         *bool   `json:"isExportable,omitempty"`
	HasDeleteProtection  *bool   `json:"hasDeleteProtection,omitempty"`
	IsPublicKeyPublished *bool   `json:"isPublicKeyPublished,omitempty"`
}

type DeleteCmekEventMetadata struct {
	KeyID string `json:"keyId"`
}

type UpdateCmekEventMetadata struct {
	KeyID                string  `json:"keyId"`
	KeyName              string  `json:"keyName"`
	Name                 *string `json:"name,omitempty"`
	Description          *string `json:"description,omitempty"`
	HasDeleteProtection  *bool   `json:"hasDeleteProtection,omitempty"`
	IsPublicKeyPublished *bool   `json:"isPublicKeyPublished,omitempty"`
}

type RotateCmekEventMetadata struct {
	KeyID   string `json:"keyId"`
	Version int    `json:"version"`
}

type GetCmeksEventMetadata struct {
	KeyIDs []string `json:"keyIds"`
}

type GetCmekEventMetadata struct {
	KeyID string `json:"keyId"`
}

type CmekEncryptEventMetadata struct {
	KeyID string `json:"keyId"`
}

type CmekDecryptEventMetadata struct {
	KeyID string `json:"keyId"`
}

type CmekSignEventMetadata struct {
	KeyID            string `json:"keyId"`
	SigningAlgorithm string `json:"signingAlgorithm"`
	Signature        string `json:"signature"`
}

type CmekVerifyEventMetadata struct {
	KeyID            string `json:"keyId"`
	SigningAlgorithm string `json:"signingAlgorithm"`
	Signature        string `json:"signature"`
	SignatureValid   bool   `json:"signatureValid"`
}

type CmekGenerateMacEventMetadata struct {
	KeyID        string `json:"keyId"`
	MacAlgorithm string `json:"macAlgorithm"`
	Mac          string `json:"mac"`
}

type CmekVerifyMacEventMetadata struct {
	KeyID        string `json:"keyId"`
	MacAlgorithm string `json:"macAlgorithm"`
	Mac          string `json:"mac"`
	MacValid     bool   `json:"macValid"`
}

type CmekEncapsulateEventMetadata struct {
	KeyID        string `json:"keyId"`
	KeyName      string `json:"keyName"`
	KemAlgorithm string `json:"kemAlgorithm"`
}

type CmekDecapsulateEventMetadata struct {
	KeyID        string `json:"keyId"`
	KeyName      string `json:"keyName"`
	KemAlgorithm string `json:"kemAlgorithm"`
}

type CmekWrapKeyEventMetadata struct {
	KeyID        string `json:"keyId"`
	KeyName      string `json:"keyName"`
	KemAlgorithm string `json:"kemAlgorithm"`
}

type CmekUnwrapKeyEventMetadata struct {
	KeyID        string `json:"keyId"`
	KeyName      string `json:"keyName"`
	KemAlgorithm string `json:"kemAlgorithm"`
}

type CmekListSigningAlgorithmsEventMetadata struct {
	KeyID string `json:"keyId"`
}

type CmekGetPublicKeyEventMetadata struct {
	KeyID   string `json:"keyId"`
	KeyName string `json:"keyName"`
}

type CmekGetPrivateKeyEventMetadata struct {
	KeyID   string `json:"keyId"`
	KeyName string `json:"keyName"`
}

type CmekBulkGetPrivateKeysEventMetadata struct {
	Keys []CmekBulkGetPrivateKeysEventMetadataKeysItem `json:"keys"`
}

type CmekBulkGetPrivateKeysEventMetadataKeysItem struct {
	KeyID string `json:"keyId"`
	Name  string `json:"name"`
}

type CmekBulkImportKeysEventMetadata struct {
	KeyNames       []string `json:"keyNames"`
	FailedKeyNames []string `json:"failedKeyNames"`
	ProjectID      string   `json:"projectId"`
}

type CreateKmipClientEventMetadata struct {
	Name        string   `json:"name"`
	ID          string   `json:"id"`
	Permissions []string `json:"permissions"`
}

type UpdateKmipClientEventMetadata struct {
	Name        string   `json:"name"`
	ID          string   `json:"id"`
	Permissions []string `json:"permissions"`
}

type DeleteKmipClientEventMetadata struct {
	ID string `json:"id"`
}

type GetKmipClientEventMetadata struct {
	ID string `json:"id"`
}

type GetKmipClientsEventMetadata struct {
	IDs []string `json:"ids"`
}

type CreateKmipClientCertificateEventMetadata struct {
	ClientID     string  `json:"clientId"`
	TTL          string  `json:"ttl"`
	KeyAlgorithm *string `json:"keyAlgorithm,omitempty"`
	SerialNumber string  `json:"serialNumber"`
	IsFromCsr    bool    `json:"isFromCsr"`
}

type KmipOperationGetEventMetadata struct {
	ID string `json:"id"`
}

type KmipOperationDestroyEventMetadata struct {
	ID string `json:"id"`
}

type KmipOperationCreateEventMetadata struct {
	ID        string `json:"id"`
	Algorithm string `json:"algorithm"`
}

type KmipOperationGetAttributesEventMetadata struct {
	ID string `json:"id"`
}

type KmipOperationActivateEventMetadata struct {
	ID string `json:"id"`
}

type KmipOperationRevokeEventMetadata struct {
	ID string `json:"id"`
}

type KmipOperationLocateEventMetadata struct {
	IDs []string `json:"ids"`
}

type KmipOperationRegisterEventMetadata struct {
	ID        string `json:"id"`
	Algorithm string `json:"algorithm"`
	Name      string `json:"name"`
}

type SetupKmipEventMetadata struct {
	KeyAlgorithm string `json:"keyAlgorithm"`
}

type GetKmipEventMetadata struct {
	ID string `json:"id"`
}

type CreateAlertEventMetadata struct {
	AlertID      string  `json:"alertId"`
	Name         string  `json:"name"`
	ResourceType string  `json:"resourceType"`
	ResourceID   *string `json:"resourceId,omitempty"`
	ResourceName *string `json:"resourceName,omitempty"`
	EventType    string  `json:"eventType"`
}

type UpdateAlertEventMetadata struct {
	AlertID      string  `json:"alertId"`
	Name         string  `json:"name"`
	ResourceType string  `json:"resourceType"`
	ResourceID   *string `json:"resourceId,omitempty"`
	ResourceName *string `json:"resourceName,omitempty"`
	EventType    string  `json:"eventType"`
}

type DeleteAlertEventMetadata struct {
	AlertID      string  `json:"alertId"`
	Name         string  `json:"name"`
	ResourceType string  `json:"resourceType"`
	ResourceID   *string `json:"resourceId,omitempty"`
	ResourceName *string `json:"resourceName,omitempty"`
	EventType    string  `json:"eventType"`
}

type TestAlertChannelEventMetadata struct {
	ChannelID    *string `json:"channelId,omitempty"`
	ChannelName  *string `json:"channelName,omitempty"`
	ChannelType  string  `json:"channelType"`
	ResourceType string  `json:"resourceType"`
	ResourceID   *string `json:"resourceId,omitempty"`
	ResourceName *string `json:"resourceName,omitempty"`
	Success      bool    `json:"success"`
	DeliveredTo  *int    `json:"deliveredTo,omitempty"`
	Error        *string `json:"error,omitempty"`
}

type AlertDeliveryFailedEventMetadata struct {
	AlertID      string                                         `json:"alertId"`
	Name         string                                         `json:"name"`
	ResourceType string                                         `json:"resourceType"`
	ResourceID   *string                                        `json:"resourceId,omitempty"`
	ResourceName *string                                        `json:"resourceName,omitempty"`
	EventType    string                                         `json:"eventType"`
	Status       string                                         `json:"status"`
	Channels     []AlertDeliveryFailedEventMetadataChannelsItem `json:"channels"`
}

type AlertDeliveryFailedEventMetadataChannelsItem struct {
	ChannelID             string   `json:"channelId"`
	ChannelName           string   `json:"channelName"`
	ChannelType           string   `json:"channelType"`
	Error                 *string  `json:"error,omitempty"`
	FailedRecipients      []string `json:"failedRecipients,omitempty"`
	FailedRecipientCount  *int     `json:"failedRecipientCount,omitempty"`
	RefusedRecipients     []string `json:"refusedRecipients,omitempty"`
	RefusedRecipientCount *int     `json:"refusedRecipientCount,omitempty"`
}

type CreateAuditLogStreamEventMetadata struct {
	LogStreamID     string                                    `json:"logStreamId"`
	Provider        string                                    `json:"provider"`
	DestinationHost string                                    `json:"destinationHost"`
	Filters         *CreateAuditLogStreamEventMetadataFilters `json:"filters"`
}

type CreateAuditLogStreamEventMetadataFilters struct {
	Products           []string                                                    `json:"products,omitempty"`
	PamSessionActivity *CreateAuditLogStreamEventMetadataFiltersPamSessionActivity `json:"pamSessionActivity,omitempty"`
}

type CreateAuditLogStreamEventMetadataFiltersPamSessionActivity struct {
	IncludeOutput bool `json:"includeOutput"`
}

type UpdateAuditLogStreamEventMetadata struct {
	LogStreamID     string                                    `json:"logStreamId"`
	Provider        string                                    `json:"provider"`
	DestinationHost string                                    `json:"destinationHost"`
	Filters         *UpdateAuditLogStreamEventMetadataFilters `json:"filters"`
}

type UpdateAuditLogStreamEventMetadataFilters struct {
	Products           []string                                                    `json:"products,omitempty"`
	PamSessionActivity *UpdateAuditLogStreamEventMetadataFiltersPamSessionActivity `json:"pamSessionActivity,omitempty"`
}

type UpdateAuditLogStreamEventMetadataFiltersPamSessionActivity struct {
	IncludeOutput bool `json:"includeOutput"`
}

type DeleteAuditLogStreamEventMetadata struct {
	LogStreamID     string `json:"logStreamId"`
	Provider        string `json:"provider"`
	DestinationHost string `json:"destinationHost"`
}

type CreateSubOrganizationEventMetadata struct {
	Name           string `json:"name"`
	Slug           string `json:"slug"`
	OrganizationID string `json:"organizationId"`
}

type UpdateSubOrganizationEventMetadata struct {
	Name           string `json:"name"`
	Slug           string `json:"slug"`
	OrganizationID string `json:"organizationId"`
}

type DeleteSubOrganizationEventMetadata struct {
	Name           string `json:"name"`
	Slug           string `json:"slug"`
	OrganizationID string `json:"organizationId"`
}

type JoinSubOrganizationEventMetadata struct {
	Name           string `json:"name"`
	Slug           string `json:"slug"`
	OrganizationID string `json:"organizationId"`
}

type UpdateUserOrgMembershipEventMetadata struct {
	MembershipID string   `json:"membershipId"`
	UserID       string   `json:"userId"`
	Role         *string  `json:"role,omitempty"`
	IsActive     *bool    `json:"isActive,omitempty"`
	MetadataKeys []string `json:"metadataKeys,omitempty"`
}

type DeleteUserOrgMembershipEventMetadata struct {
	MembershipID string `json:"membershipId"`
	UserID       string `json:"userId"`
}

type InviteOrgMembersEventMetadata struct {
	InviteeEmails        []string                                    `json:"inviteeEmails"`
	OrganizationRoleSlug string                                      `json:"organizationRoleSlug"`
	Projects             []InviteOrgMembersEventMetadataProjectsItem `json:"projects,omitempty"`
}

type InviteOrgMembersEventMetadataProjectsItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type CreateGroupEventMetadata struct {
	GroupID string `json:"groupId"`
	Name    string `json:"name"`
	Slug    string `json:"slug"`
	Role    string `json:"role"`
}

type UpdateGroupEventMetadata struct {
	GroupID string  `json:"groupId"`
	Name    *string `json:"name,omitempty"`
	Slug    *string `json:"slug,omitempty"`
	Role    *string `json:"role,omitempty"`
}

type DeleteGroupEventMetadata struct {
	GroupID string `json:"groupId"`
	Name    string `json:"name"`
	Slug    string `json:"slug"`
}

type LinkGroupToSubOrgEventMetadata struct {
	GroupID   string                                    `json:"groupId"`
	GroupName string                                    `json:"groupName"`
	Roles     []LinkGroupToSubOrgEventMetadataRolesItem `json:"roles"`
}

type LinkGroupToSubOrgEventMetadataRolesItem struct {
	Role                     string  `json:"role"`
	IsTemporary              bool    `json:"isTemporary"`
	TemporaryMode            *string `json:"temporaryMode,omitempty"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
}

type UpdateGroupOrgMembershipEventMetadata struct {
	GroupID   string                                           `json:"groupId"`
	GroupName string                                           `json:"groupName"`
	Roles     []UpdateGroupOrgMembershipEventMetadataRolesItem `json:"roles"`
}

type UpdateGroupOrgMembershipEventMetadataRolesItem struct {
	Role                     string  `json:"role"`
	IsTemporary              bool    `json:"isTemporary"`
	TemporaryMode            *string `json:"temporaryMode,omitempty"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
}

type UnlinkGroupFromSubOrgEventMetadata struct {
	GroupID   string `json:"groupId"`
	GroupName string `json:"groupName"`
}

type AddUserToGroupEventMetadata struct {
	GroupID       string  `json:"groupId"`
	GroupName     string  `json:"groupName"`
	UserID        string  `json:"userId"`
	Username      string  `json:"username"`
	Source        *string `json:"source,omitempty"`
	GithubOrgName *string `json:"githubOrgName,omitempty"`
	SyncTrigger   *string `json:"syncTrigger,omitempty"`
}

type RemoveUserFromGroupEventMetadata struct {
	GroupID       string  `json:"groupId"`
	GroupName     string  `json:"groupName"`
	UserID        string  `json:"userId"`
	Username      string  `json:"username"`
	Source        *string `json:"source,omitempty"`
	GithubOrgName *string `json:"githubOrgName,omitempty"`
	SyncTrigger   *string `json:"syncTrigger,omitempty"`
}

type UserLoginEventMetadata struct {
	OrganizationID *string       `json:"organizationId,omitempty"`
	AuthProvider   *string       `json:"authProvider,omitempty"`
	IdpMfa         *IdpMfaSignal `json:"idpMfa,omitempty"`
}

type IdpMfaSignal struct {
	Verified bool     `json:"verified"`
	Evidence []string `json:"evidence"`
	Received []string `json:"received"`
}

type SelectOrganizationEventMetadata struct {
	OrganizationID   string  `json:"organizationId"`
	OrganizationName string  `json:"organizationName"`
	MfaSatisfiedBy   *string `json:"mfaSatisfiedBy,omitempty"`
}

type SelectOrganizationRefusedEventMetadata struct {
	OrganizationID   string `json:"organizationId"`
	OrganizationName string `json:"organizationName"`
}

type SelectSubOrganizationEventMetadata struct {
	OrganizationID     string  `json:"organizationId"`
	OrganizationName   string  `json:"organizationName"`
	RootOrganizationID string  `json:"rootOrganizationId"`
	MfaSatisfiedBy     *string `json:"mfaSatisfiedBy,omitempty"`
}

type UpdateExternalGroupOrgRoleMappingsEventMetadata struct {
	Mappings []UpdateExternalGroupOrgRoleMappingsEventMetadataMappingsItem `json:"mappings"`
}

type UpdateExternalGroupOrgRoleMappingsEventMetadataMappingsItem struct {
	GroupName string `json:"groupName"`
	RoleSlug  string `json:"roleSlug"`
}

type OidcGroupMembershipMappingAssignUserEventMetadata struct {
	AssignedToGroups []OidcGroupMembershipMappingAssignUserEventMetadataAssignedToGroupsItem `json:"assignedToGroups"`
	UserID           string                                                                  `json:"userId"`
	UserEmail        string                                                                  `json:"userEmail"`
	UserGroupsClaim  []string                                                                `json:"userGroupsClaim"`
}

type OidcGroupMembershipMappingAssignUserEventMetadataAssignedToGroupsItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type OidcGroupMembershipMappingRemoveUserEventMetadata struct {
	RemovedFromGroups []OidcGroupMembershipMappingRemoveUserEventMetadataRemovedFromGroupsItem `json:"removedFromGroups"`
	UserID            string                                                                   `json:"userId"`
	UserEmail         string                                                                   `json:"userEmail"`
	UserGroupsClaim   []string                                                                 `json:"userGroupsClaim"`
}

type OidcGroupMembershipMappingRemoveUserEventMetadataRemovedFromGroupsItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type OidcProvisionedPlaceholderAdoptedEventMetadata struct {
	UserID           string `json:"userId"`
	ExternalID       string `json:"externalId"`
	PreviousUsername string `json:"previousUsername"`
	NewUsername      string `json:"newUsername"`
}

type SsoUserProfileSyncedEventMetadata struct {
	UserID            string  `json:"userId"`
	AliasType         string  `json:"aliasType"`
	ExternalID        string  `json:"externalId"`
	PreviousEmail     *string `json:"previousEmail,omitempty"`
	NewEmail          *string `json:"newEmail,omitempty"`
	PreviousFirstName *string `json:"previousFirstName,omitempty"`
	NewFirstName      *string `json:"newFirstName,omitempty"`
	PreviousLastName  *string `json:"previousLastName,omitempty"`
	NewLastName       *string `json:"newLastName,omitempty"`
}

type SsoUserEmailSyncSkippedEventMetadata struct {
	UserID            string  `json:"userId"`
	AliasType         string  `json:"aliasType"`
	ExternalID        string  `json:"externalId"`
	CurrentEmail      string  `json:"currentEmail"`
	AssertedEmail     string  `json:"assertedEmail"`
	Reason            string  `json:"reason"`
	ConflictingUserID *string `json:"conflictingUserId,omitempty"`
}

type MicrosoftTeamsWorkflowIntegrationCreateEventMetadata struct {
	TenantID    string  `json:"tenantId"`
	Slug        string  `json:"slug"`
	Description *string `json:"description,omitempty"`
}

type MicrosoftTeamsWorkflowIntegrationDeleteEventMetadata struct {
	TenantID string `json:"tenantId"`
	ID       string `json:"id"`
	Slug     string `json:"slug"`
}

type MicrosoftTeamsWorkflowIntegrationCheckInstallationStatusEventMetadata struct {
	TenantID string `json:"tenantId"`
	Slug     string `json:"slug"`
}

type MicrosoftTeamsWorkflowIntegrationGetTeamsEventMetadata struct {
	TenantID string `json:"tenantId"`
	Slug     string `json:"slug"`
	ID       string `json:"id"`
}

type MicrosoftTeamsWorkflowIntegrationGetEventMetadata struct {
	TenantID string `json:"tenantId"`
	Slug     string `json:"slug"`
	ID       string `json:"id"`
}

type MicrosoftTeamsWorkflowIntegrationUpdateEventMetadata struct {
	TenantID       string  `json:"tenantId"`
	Slug           string  `json:"slug"`
	ID             string  `json:"id"`
	NewSlug        *string `json:"newSlug,omitempty"`
	NewDescription *string `json:"newDescription,omitempty"`
}

type OrgAiConfigUpdateEventMetadata struct {
	ConnectionID   *string `json:"connectionId"`
	ConnectionName *string `json:"connectionName"`
	Model          *string `json:"model"`
}

type OrgUpdateEventMetadata struct {
	Name                                  *string  `json:"name,omitempty"`
	Slug                                  *string  `json:"slug,omitempty"`
	AuthEnforced                          *bool    `json:"authEnforced,omitempty"`
	ScimEnabled                           *bool    `json:"scimEnabled,omitempty"`
	DefaultMembershipRoleSlug             *string  `json:"defaultMembershipRoleSlug,omitempty"`
	EnforceMfa                            *bool    `json:"enforceMfa,omitempty"`
	AllowedMfaMethods                     []string `json:"allowedMfaMethods,omitempty"`
	AllowSecretSharingOutsideOrganization *bool    `json:"allowSecretSharingOutsideOrganization,omitempty"`
	BypassOrgAuthEnabled                  *bool    `json:"bypassOrgAuthEnabled,omitempty"`
	UserTokenExpiration                   *string  `json:"userTokenExpiration,omitempty"`
	SecretsProductEnabled                 *bool    `json:"secretsProductEnabled,omitempty"`
	PkiProductEnabled                     *bool    `json:"pkiProductEnabled,omitempty"`
	KmsProductEnabled                     *bool    `json:"kmsProductEnabled,omitempty"`
	ScannerProductEnabled                 *bool    `json:"scannerProductEnabled,omitempty"`
	ShareSecretsProductEnabled            *bool    `json:"shareSecretsProductEnabled,omitempty"`
	McpEnabled                            *bool    `json:"mcpEnabled,omitempty"`
}

type CreateAuditReportEventMetadata struct {
	AuditReportID  string   `json:"auditReportId"`
	ProjectID      string   `json:"projectId"`
	ReportTypes    []string `json:"reportTypes"`
	RecipientCount int      `json:"recipientCount"`
}

type GetAuditReportsEventMetadata struct {
	ProjectID string `json:"projectId"`
}

type GetAuditReportEventMetadata struct {
	AuditReportID string `json:"auditReportId"`
	ProjectID     string `json:"projectId"`
}

type DeleteAuditReportEventMetadata struct {
	AuditReportID string `json:"auditReportId"`
	ProjectID     string `json:"projectId"`
}

type CreateOrgAuditReportEventMetadata struct {
	AuditReportID  string   `json:"auditReportId"`
	ReportTypes    []string `json:"reportTypes"`
	RecipientCount int      `json:"recipientCount"`
}

type GetOrgAuditReportsEventMetadata struct {
	Offset int `json:"offset"`
	Limit  int `json:"limit"`
}

type DeleteOrgAuditReportEventMetadata struct {
	AuditReportID string `json:"auditReportId"`
}

type ExportAuditLogsEventMetadata struct {
	Format        string                               `json:"format"`
	ExportedCount int                                  `json:"exportedCount"`
	Truncated     bool                                 `json:"truncated"`
	Completed     bool                                 `json:"completed"`
	StartDate     string                               `json:"startDate"`
	EndDate       string                               `json:"endDate"`
	Filters       *ExportAuditLogsEventMetadataFilters `json:"filters,omitempty"`
}

type ExportAuditLogsEventMetadataFilters struct {
	EventType     []string          `json:"eventType,omitempty"`
	EventClass    []string          `json:"eventClass,omitempty"`
	ActorType     *string           `json:"actorType,omitempty"`
	ActorID       *string           `json:"actorId,omitempty"`
	UserAgentType *string           `json:"userAgentType,omitempty"`
	Environment   *string           `json:"environment,omitempty"`
	SecretPath    *string           `json:"secretPath,omitempty"`
	SecretKey     *string           `json:"secretKey,omitempty"`
	Certificate   *string           `json:"certificate,omitempty"`
	EventMetadata map[string]string `json:"eventMetadata,omitempty"`
}

type PermissionDeniedEventMetadata struct {
	SuppressedRepeats        *int           `json:"suppressedRepeats,omitempty"`
	SuppressedFrom           *string        `json:"suppressedFrom,omitempty"`
	SuppressedUntil          *string        `json:"suppressedUntil,omitempty"`
	PermissionAction         *string        `json:"permissionAction,omitempty"`
	PermissionSubject        *string        `json:"permissionSubject,omitempty"`
	PermissionSubjectDetails map[string]any `json:"permissionSubjectDetails,omitempty"`
	ErrorName                string         `json:"errorName"`
	Route                    *string        `json:"route,omitempty"`
	Method                   string         `json:"method"`
}

type UpdateAuditLogSettingsEventMetadata struct {
	Scope                  string                                                `json:"scope"`
	EventClasses           []UpdateAuditLogSettingsEventMetadataEventClassesItem `json:"eventClasses,omitempty"`
	AuditLogsRetentionDays *int                                                  `json:"auditLogsRetentionDays,omitempty"`
}

type UpdateAuditLogSettingsEventMetadataEventClassesItem struct {
	EventClass string `json:"eventClass"`
	IsEnabled  bool   `json:"isEnabled"`
}

type OrgRoleCreateEventMetadata struct {
	RoleID      string  `json:"roleId"`
	Slug        string  `json:"slug"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
	Permissions string  `json:"permissions"`
}

type OrgRoleUpdateEventMetadata struct {
	RoleID      string  `json:"roleId"`
	Slug        *string `json:"slug,omitempty"`
	Name        *string `json:"name,omitempty"`
	Description *string `json:"description,omitempty"`
	Permissions *string `json:"permissions,omitempty"`
}

type OrgRoleDeleteEventMetadata struct {
	RoleID string `json:"roleId"`
	Slug   string `json:"slug"`
	Name   string `json:"name"`
}

type CreateOauthClientEventMetadata struct {
	ClientDbID                   string   `json:"clientDbId"`
	ClientID                     string   `json:"clientId"`
	Name                         string   `json:"name"`
	GrantTypes                   []string `json:"grantTypes"`
	AccessTokenTTL               int      `json:"accessTokenTTL"`
	TokenExchangeAudience        *string  `json:"tokenExchangeAudience,omitempty"`
	TokenExchangeIdpSatisfiesMfa bool     `json:"tokenExchangeIdpSatisfiesMfa"`
}

type UpdateOauthClientEventMetadata struct {
	ClientDbID                   string   `json:"clientDbId"`
	ClientID                     string   `json:"clientId"`
	Name                         string   `json:"name"`
	GrantTypes                   []string `json:"grantTypes"`
	AccessTokenTTL               int      `json:"accessTokenTTL"`
	TokenExchangeAudience        *string  `json:"tokenExchangeAudience,omitempty"`
	TokenExchangeIdpSatisfiesMfa bool     `json:"tokenExchangeIdpSatisfiesMfa"`
}

type DeleteOauthClientEventMetadata struct {
	ClientDbID string `json:"clientDbId"`
	ClientID   string `json:"clientId"`
	Name       string `json:"name"`
}

type RotateOauthClientSecretEventMetadata struct {
	ClientDbID string `json:"clientDbId"`
	ClientID   string `json:"clientId"`
	Name       string `json:"name"`
}

type OauthClientAuthorizeEventMetadata struct {
	ClientID   string   `json:"clientId"`
	ClientName string   `json:"clientName"`
	Scopes     []string `json:"scopes"`
	Resource   *string  `json:"resource,omitempty"`
}

type RevokeMcpConnectionEventMetadata struct {
	ConnectionID   string  `json:"connectionId"`
	MemberUserID   string  `json:"memberUserId"`
	MemberEmail    *string `json:"memberEmail"`
	MemberUsername string  `json:"memberUsername"`
	ClientID       *string `json:"clientId"`
	ClientName     string  `json:"clientName"`
}

type OauthClientTokenExchangeEventMetadata struct {
	ClientDbID        string `json:"clientDbId"`
	ClientID          string `json:"clientId"`
	ClientName        string `json:"clientName"`
	SubjectUserID     string `json:"subjectUserId"`
	SubjectExternalID string `json:"subjectExternalId"`
	TokenVersionID    string `json:"tokenVersionId"`
}

type IssueOidcTokenEventMetadata struct {
	ConnectionID   string `json:"connectionId"`
	ConnectionName string `json:"connectionName"`
	Audience       string `json:"audience"`
}

type CreateEmailDomainEventMetadata struct {
	EmailDomainID string `json:"emailDomainId"`
	Domain        string `json:"domain"`
}

type VerifyEmailDomainEventMetadata struct {
	EmailDomainID string `json:"emailDomainId"`
	Domain        string `json:"domain"`
}

type DeleteEmailDomainEventMetadata struct {
	EmailDomainID string `json:"emailDomainId"`
	Domain        string `json:"domain"`
}

type OrgSsoSettingsUpdateEventMetadata struct {
	AuthEnforced          *bool   `json:"authEnforced,omitempty"`
	GoogleSsoAuthEnforced *bool   `json:"googleSsoAuthEnforced,omitempty"`
	BypassOrgAuthEnabled  *bool   `json:"bypassOrgAuthEnabled,omitempty"`
	SsoMfaTrust           *string `json:"ssoMfaTrust,omitempty"`
	TrustSsoEmails        *bool   `json:"trustSsoEmails,omitempty"`
}

type CreateOidcConfigEventMetadata struct {
	OidcConfigID           string   `json:"oidcConfigId"`
	OrganizationName       string   `json:"organizationName"`
	ConfigurationType      string   `json:"configurationType"`
	DiscoveryURL           *string  `json:"discoveryURL,omitempty"`
	Issuer                 *string  `json:"issuer,omitempty"`
	AuthorizationEndpoint  *string  `json:"authorizationEndpoint,omitempty"`
	JwksURI                *string  `json:"jwksUri,omitempty"`
	TokenEndpoint          *string  `json:"tokenEndpoint,omitempty"`
	UserinfoEndpoint       *string  `json:"userinfoEndpoint,omitempty"`
	AllowedEmailDomains    *string  `json:"allowedEmailDomains,omitempty"`
	IsActive               bool     `json:"isActive"`
	ManageGroupMemberships bool     `json:"manageGroupMemberships"`
	JWTSignatureAlgorithm  string   `json:"jwtSignatureAlgorithm"`
	MfaClaimName           string   `json:"mfaClaimName"`
	MfaAmrValues           []string `json:"mfaAmrValues,omitempty"`
	GroupsClaimName        string   `json:"groupsClaimName"`
	AdditionalScopes       []string `json:"additionalScopes,omitempty"`
}

type UpdateOidcConfigEventMetadata struct {
	OidcConfigID             string   `json:"oidcConfigId"`
	OrganizationName         string   `json:"organizationName"`
	ClientCredentialsUpdated bool     `json:"clientCredentialsUpdated"`
	SsoEnforcementDisabled   bool     `json:"ssoEnforcementDisabled"`
	ConfigurationType        *string  `json:"configurationType,omitempty"`
	DiscoveryURL             *string  `json:"discoveryURL,omitempty"`
	Issuer                   *string  `json:"issuer,omitempty"`
	AuthorizationEndpoint    *string  `json:"authorizationEndpoint,omitempty"`
	JwksURI                  *string  `json:"jwksUri,omitempty"`
	TokenEndpoint            *string  `json:"tokenEndpoint,omitempty"`
	UserinfoEndpoint         *string  `json:"userinfoEndpoint,omitempty"`
	AllowedEmailDomains      *string  `json:"allowedEmailDomains,omitempty"`
	IsActive                 *bool    `json:"isActive,omitempty"`
	ManageGroupMemberships   *bool    `json:"manageGroupMemberships,omitempty"`
	JWTSignatureAlgorithm    *string  `json:"jwtSignatureAlgorithm,omitempty"`
	MfaClaimName             *string  `json:"mfaClaimName,omitempty"`
	MfaAmrValues             []string `json:"mfaAmrValues,omitempty"`
	GroupsClaimName          *string  `json:"groupsClaimName,omitempty"`
	AdditionalScopes         []string `json:"additionalScopes,omitempty"`
}

type DeleteOidcConfigEventMetadata struct {
	OidcConfigID     string `json:"oidcConfigId"`
	OrganizationName string `json:"organizationName"`
}

type CreateSamlConfigEventMetadata struct {
	SamlConfigID       string   `json:"samlConfigId"`
	OrganizationName   string   `json:"organizationName"`
	AuthProvider       string   `json:"authProvider"`
	IsActive           bool     `json:"isActive"`
	EntryPoint         string   `json:"entryPoint"`
	Issuer             string   `json:"issuer"`
	EnableGroupSync    *bool    `json:"enableGroupSync,omitempty"`
	MfaSignalAttribute *string  `json:"mfaSignalAttribute,omitempty"`
	MfaAuthnContexts   []string `json:"mfaAuthnContexts,omitempty"`
	MfaAttributeValues []string `json:"mfaAttributeValues,omitempty"`
}

type UpdateSamlConfigEventMetadata struct {
	SamlConfigID           string   `json:"samlConfigId"`
	OrganizationName       string   `json:"organizationName"`
	CertUpdated            bool     `json:"certUpdated"`
	SsoEnforcementDisabled bool     `json:"ssoEnforcementDisabled"`
	AuthProvider           *string  `json:"authProvider,omitempty"`
	IsActive               *bool    `json:"isActive,omitempty"`
	EntryPoint             *string  `json:"entryPoint,omitempty"`
	Issuer                 *string  `json:"issuer,omitempty"`
	EnableGroupSync        *bool    `json:"enableGroupSync,omitempty"`
	MfaSignalAttribute     *string  `json:"mfaSignalAttribute,omitempty"`
	MfaAuthnContexts       []string `json:"mfaAuthnContexts,omitempty"`
	MfaAttributeValues     []string `json:"mfaAttributeValues,omitempty"`
}

type DeleteSamlConfigEventMetadata struct {
	SamlConfigID     string `json:"samlConfigId"`
	OrganizationName string `json:"organizationName"`
}

type CreateLdapConfigEventMetadata struct {
	LdapConfigID        string `json:"ldapConfigId"`
	OrganizationName    string `json:"organizationName"`
	IsActive            bool   `json:"isActive"`
	URL                 string `json:"url"`
	BindDN              string `json:"bindDN"`
	SearchBase          string `json:"searchBase"`
	SearchFilter        string `json:"searchFilter"`
	UniqueUserAttribute string `json:"uniqueUserAttribute"`
	GroupSearchBase     string `json:"groupSearchBase"`
	GroupSearchFilter   string `json:"groupSearchFilter"`
}

type UpdateLdapConfigEventMetadata struct {
	LdapConfigID             string  `json:"ldapConfigId"`
	OrganizationName         string  `json:"organizationName"`
	BindPassUpdated          bool    `json:"bindPassUpdated"`
	CACertUpdated            bool    `json:"caCertUpdated"`
	ClientCertificateUpdated bool    `json:"clientCertificateUpdated"`
	SsoEnforcementDisabled   bool    `json:"ssoEnforcementDisabled"`
	IsActive                 *bool   `json:"isActive,omitempty"`
	URL                      *string `json:"url,omitempty"`
	BindDN                   *string `json:"bindDN,omitempty"`
	SearchBase               *string `json:"searchBase,omitempty"`
	SearchFilter             *string `json:"searchFilter,omitempty"`
	UniqueUserAttribute      *string `json:"uniqueUserAttribute,omitempty"`
	GroupSearchBase          *string `json:"groupSearchBase,omitempty"`
	GroupSearchFilter        *string `json:"groupSearchFilter,omitempty"`
}

type DeleteLdapConfigEventMetadata struct {
	LdapConfigID     string `json:"ldapConfigId"`
	OrganizationName string `json:"organizationName"`
}

type CreateLdapGroupMapEventMetadata struct {
	LdapConfigID     string `json:"ldapConfigId"`
	OrganizationName string `json:"organizationName"`
	LdapGroupMapID   string `json:"ldapGroupMapId"`
	LdapGroupCN      string `json:"ldapGroupCN"`
	GroupSlug        string `json:"groupSlug"`
}

type DeleteLdapGroupMapEventMetadata struct {
	LdapConfigID     string `json:"ldapConfigId"`
	OrganizationName string `json:"organizationName"`
	LdapGroupMapID   string `json:"ldapGroupMapId"`
	LdapGroupCN      string `json:"ldapGroupCN"`
	GroupSlug        string `json:"groupSlug"`
}

type PamSessionStartEventMetadata struct {
	SessionID   string  `json:"sessionId"`
	AccountID   *string `json:"accountId,omitempty"`
	AccountName string  `json:"accountName"`
}

type PamSessionEndEventMetadata struct {
	SessionID   string  `json:"sessionId"`
	AccountID   *string `json:"accountId,omitempty"`
	AccountName string  `json:"accountName"`
}

type PamSessionTerminateEventMetadata struct {
	SessionID          string  `json:"sessionId"`
	AccountID          *string `json:"accountId,omitempty"`
	AccountName        string  `json:"accountName"`
	SessionDescription *string `json:"sessionDescription,omitempty"`
	Reason             *string `json:"reason,omitempty"`
}

type PamSessionChunkUploadEventMetadata struct {
	SessionID       string  `json:"sessionId"`
	AccountID       *string `json:"accountId,omitempty"`
	ChunkIndex      int     `json:"chunkIndex"`
	StorageBackend  string  `json:"storageBackend"`
	CiphertextBytes int     `json:"ciphertextBytes"`
}

type PamSessionUploadTokenInvalidEventMetadata struct {
	SessionID  string  `json:"sessionId"`
	AccountID  *string `json:"accountId,omitempty"`
	ChunkIndex *int    `json:"chunkIndex,omitempty"`
}

type PamAccountTemplateCreateEventMetadata struct {
	TemplateID  string `json:"templateId"`
	Name        string `json:"name"`
	AccountType string `json:"accountType"`
}

type PamAccountTemplateUpdateEventMetadata struct {
	TemplateID string  `json:"templateId"`
	Name       *string `json:"name,omitempty"`
}

type PamAccountTemplateDeleteEventMetadata struct {
	TemplateID string `json:"templateId"`
	Name       string `json:"name"`
}

type PamFolderCreateEventMetadata struct {
	FolderID    string  `json:"folderId"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
}

type PamFolderUpdateEventMetadata struct {
	FolderID    string  `json:"folderId"`
	Name        *string `json:"name,omitempty"`
	Description *string `json:"description,omitempty"`
}

type PamFolderDeleteEventMetadata struct {
	FolderID   string `json:"folderId"`
	FolderName string `json:"folderName"`
}

type OrgAdminAccessPamFolderEventMetadata struct {
	FolderID     string  `json:"folderId"`
	FolderName   string  `json:"folderName"`
	PreviousRole *string `json:"previousRole"`
}

type PamProductMemberAddEventMetadata struct {
	UserID     *string `json:"userId,omitempty"`
	GroupID    *string `json:"groupId,omitempty"`
	IdentityID *string `json:"identityId,omitempty"`
	Role       string  `json:"role"`
}

type PamProductMemberUpdateEventMetadata struct {
	UserID     *string `json:"userId,omitempty"`
	GroupID    *string `json:"groupId,omitempty"`
	IdentityID *string `json:"identityId,omitempty"`
	Role       string  `json:"role"`
}

type PamProductMemberRemoveEventMetadata struct {
	UserID     *string `json:"userId,omitempty"`
	GroupID    *string `json:"groupId,omitempty"`
	IdentityID *string `json:"identityId,omitempty"`
}

type PamFolderMemberAddEventMetadata struct {
	FolderID   string  `json:"folderId"`
	UserID     *string `json:"userId,omitempty"`
	GroupID    *string `json:"groupId,omitempty"`
	IdentityID *string `json:"identityId,omitempty"`
	Role       string  `json:"role"`
}

type PamFolderMemberUpdateEventMetadata struct {
	FolderID   string  `json:"folderId"`
	UserID     *string `json:"userId,omitempty"`
	GroupID    *string `json:"groupId,omitempty"`
	IdentityID *string `json:"identityId,omitempty"`
	Role       string  `json:"role"`
}

type PamFolderMemberRemoveEventMetadata struct {
	FolderID   string  `json:"folderId"`
	UserID     *string `json:"userId,omitempty"`
	GroupID    *string `json:"groupId,omitempty"`
	IdentityID *string `json:"identityId,omitempty"`
}

type PamAccountMemberAddEventMetadata struct {
	AccountID  string  `json:"accountId"`
	UserID     *string `json:"userId,omitempty"`
	GroupID    *string `json:"groupId,omitempty"`
	IdentityID *string `json:"identityId,omitempty"`
	Role       string  `json:"role"`
}

type PamAccountMemberUpdateEventMetadata struct {
	AccountID  string  `json:"accountId"`
	UserID     *string `json:"userId,omitempty"`
	GroupID    *string `json:"groupId,omitempty"`
	IdentityID *string `json:"identityId,omitempty"`
	Role       string  `json:"role"`
}

type PamAccountMemberRemoveEventMetadata struct {
	AccountID  string  `json:"accountId"`
	UserID     *string `json:"userId,omitempty"`
	GroupID    *string `json:"groupId,omitempty"`
	IdentityID *string `json:"identityId,omitempty"`
}

type PamAccountAccessEventMetadata struct {
	AccountID    string  `json:"accountId"`
	ResourceName string  `json:"resourceName"`
	AccountName  string  `json:"accountName"`
	Duration     *string `json:"duration,omitempty"`
	Reason       *string `json:"reason,omitempty"`
}

type PamWebAccessSessionTicketCreatedEventMetadata struct {
	AccountID    string `json:"accountId"`
	ResourceName string `json:"resourceName"`
	AccountName  string `json:"accountName"`
}

type PamAccountCreateEventMetadata struct {
	AccountID   string  `json:"accountId"`
	AccountType string  `json:"accountType"`
	FolderID    string  `json:"folderId"`
	TemplateID  string  `json:"templateId"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
}

type PamAccountUpdateEventMetadata struct {
	AccountID                string  `json:"accountId"`
	AccountType              string  `json:"accountType"`
	Name                     *string `json:"name,omitempty"`
	Description              *string `json:"description,omitempty"`
	FolderID                 *string `json:"folderId,omitempty"`
	TemplateID               *string `json:"templateId,omitempty"`
	GatewayID                *string `json:"gatewayId,omitempty"`
	GatewayPoolID            *string `json:"gatewayPoolId,omitempty"`
	ConnectionDetailsUpdated *bool   `json:"connectionDetailsUpdated,omitempty"`
	CredentialsUpdated       *bool   `json:"credentialsUpdated,omitempty"`
}

type PamAccountDeleteEventMetadata struct {
	AccountID   string `json:"accountId"`
	AccountType string `json:"accountType"`
	AccountName string `json:"accountName"`
}

type PamAccountSshCaCreateEventMetadata struct {
	AccountID    string `json:"accountId"`
	KeyAlgorithm string `json:"keyAlgorithm"`
}

type PamAccountCredentialsViewEventMetadata struct {
	AccountID      string  `json:"accountId"`
	AccountName    string  `json:"accountName"`
	AccountType    string  `json:"accountType"`
	FolderID       *string `json:"folderId,omitempty"`
	FolderName     *string `json:"folderName,omitempty"`
	Reason         *string `json:"reason,omitempty"`
	GrantExpiresAt *string `json:"grantExpiresAt,omitempty"`
}

type PamDiscoverySourceCreateEventMetadata struct {
	SourceID      string `json:"sourceId"`
	DiscoveryType string `json:"discoveryType"`
	Name          string `json:"name"`
}

type PamDiscoverySourceUpdateEventMetadata struct {
	SourceID      string `json:"sourceId"`
	DiscoveryType string `json:"discoveryType"`
}

type PamDiscoverySourceDeleteEventMetadata struct {
	SourceID      string `json:"sourceId"`
	DiscoveryType string `json:"discoveryType"`
}

type PamDiscoveryScanEventMetadata struct {
	SourceID        string  `json:"sourceId"`
	DiscoveryType   string  `json:"discoveryType"`
	RunID           *string `json:"runId,omitempty"`
	Status          *string `json:"status,omitempty"`
	TriggeredBy     *string `json:"triggeredBy,omitempty"`
	DiscoveredCount *int    `json:"discoveredCount,omitempty"`
	NewCount        *int    `json:"newCount,omitempty"`
	ErrorMessage    *string `json:"errorMessage,omitempty"`
}

type PamDiscoveredAccountImportEventMetadata struct {
	SourceID         string                                                        `json:"sourceId"`
	FolderID         string                                                        `json:"folderId"`
	ImportedCount    int                                                           `json:"importedCount"`
	ImportedAccounts []PamDiscoveredAccountImportEventMetadataImportedAccountsItem `json:"importedAccounts"`
}

type PamDiscoveredAccountImportEventMetadataImportedAccountsItem struct {
	DiscoveredAccountID string  `json:"discoveredAccountId"`
	AccountID           *string `json:"accountId,omitempty"`
	Name                *string `json:"name,omitempty"`
}

type PamAccountHeartbeatEventMetadata struct {
	AccountID       string  `json:"accountId"`
	AccountName     string  `json:"accountName"`
	AccountType     string  `json:"accountType"`
	HeartbeatStatus string  `json:"heartbeatStatus"`
	Manual          bool    `json:"manual"`
	Message         *string `json:"message,omitempty"`
}

type PamAccountRotateCredentialsEventMetadata struct {
	AccountID           string  `json:"accountId"`
	AccountName         string  `json:"accountName"`
	AccountType         string  `json:"accountType"`
	RotationStatus      string  `json:"rotationStatus"`
	Manual              bool    `json:"manual"`
	RotationAccountID   *string `json:"rotationAccountId,omitempty"`
	RotationAccountName *string `json:"rotationAccountName,omitempty"`
	Message             *string `json:"message,omitempty"`
}

type PamAccountSetRotationAccountEventMetadata struct {
	AccountID           string  `json:"accountId"`
	AccountName         string  `json:"accountName"`
	RotationAccountID   *string `json:"rotationAccountId"`
	RotationAccountName *string `json:"rotationAccountName"`
}

type PamAccessRequestCreateEventMetadata struct {
	RequestID      string  `json:"requestId"`
	AccountID      string  `json:"accountId"`
	AccountName    *string `json:"accountName,omitempty"`
	FolderID       string  `json:"folderId"`
	FolderName     *string `json:"folderName,omitempty"`
	RequesterName  *string `json:"requesterName,omitempty"`
	RequesterEmail *string `json:"requesterEmail,omitempty"`
	Duration       string  `json:"duration"`
	AccessType     string  `json:"accessType"`
	Reason         *string `json:"reason,omitempty"`
}

type PamDevicePostureCheckEventMetadata struct {
	AccountID          string   `json:"accountId"`
	AccountName        string   `json:"accountName"`
	FolderID           *string  `json:"folderId,omitempty"`
	FolderName         *string  `json:"folderName,omitempty"`
	AccessType         string   `json:"accessType"`
	Status             string   `json:"status"`
	DeviceSerialNumber string   `json:"deviceSerialNumber"`
	FailedChecks       []string `json:"failedChecks"`
	Message            *string  `json:"message,omitempty"`
	Via                string   `json:"via"`
}

type PamAccessRequestReviewEventMetadata struct {
	RequestID      string  `json:"requestId"`
	AccountID      *string `json:"accountId,omitempty"`
	AccountName    *string `json:"accountName,omitempty"`
	FolderID       *string `json:"folderId,omitempty"`
	FolderName     *string `json:"folderName,omitempty"`
	RequesterName  *string `json:"requesterName,omitempty"`
	RequesterEmail *string `json:"requesterEmail,omitempty"`
	Status         string  `json:"status"`
	Comment        *string `json:"comment,omitempty"`
}

type PamAccessGrantRevokeEventMetadata struct {
	RequestID    string  `json:"requestId"`
	GrantID      string  `json:"grantId"`
	AccountID    *string `json:"accountId,omitempty"`
	AccountName  *string `json:"accountName,omitempty"`
	FolderID     *string `json:"folderId,omitempty"`
	FolderName   *string `json:"folderName,omitempty"`
	GranteeName  *string `json:"granteeName,omitempty"`
	GranteeEmail *string `json:"granteeEmail,omitempty"`
}

type PamApprovalConfigUpdateEventMetadata struct {
	FolderID                            string  `json:"folderId"`
	PolicyID                            *string `json:"policyId"`
	StepCount                           int     `json:"stepCount"`
	NotificationConfigCount             *int    `json:"notificationConfigCount,omitempty"`
	BreakGlassUserCount                 *int    `json:"breakGlassUserCount,omitempty"`
	AutoApprovalRuleCount               *int    `json:"autoApprovalRuleCount,omitempty"`
	EmailApproversOnRequest             *bool   `json:"emailApproversOnRequest,omitempty"`
	SlackApproversWorkflowIntegrationID *string `json:"slackApproversWorkflowIntegrationId,omitempty"`
	SlackApproversIntegrationSlug       *string `json:"slackApproversIntegrationSlug,omitempty"`
	SlackApproversAllowDecisions        *bool   `json:"slackApproversAllowDecisions,omitempty"`
}

type PamAccessPolicyBypassedEventMetadata struct {
	PolicyType     string  `json:"policyType"`
	PolicyID       *string `json:"policyId"`
	PolicyName     *string `json:"policyName,omitempty"`
	RequestID      string  `json:"requestId"`
	GrantID        string  `json:"grantId"`
	GranteeUserID  string  `json:"granteeUserId"`
	GranteeName    *string `json:"granteeName,omitempty"`
	GranteeEmail   *string `json:"granteeEmail,omitempty"`
	AccountID      *string `json:"accountId,omitempty"`
	FolderID       *string `json:"folderId,omitempty"`
	FolderName     *string `json:"folderName,omitempty"`
	ResourceName   *string `json:"resourceName,omitempty"`
	AccountName    *string `json:"accountName,omitempty"`
	AccessDuration string  `json:"accessDuration"`
	BypassReason   string  `json:"bypassReason"`
	ApproverCount  int     `json:"approverCount"`
}

type PamAccessRequestAutoApprovedEventMetadata struct {
	ApprovalRequestID string                                                       `json:"approvalRequestId"`
	GrantID           *string                                                      `json:"grantId,omitempty"`
	AccountID         *string                                                      `json:"accountId,omitempty"`
	AccountName       *string                                                      `json:"accountName,omitempty"`
	FolderID          *string                                                      `json:"folderId,omitempty"`
	FolderName        *string                                                      `json:"folderName,omitempty"`
	RequesterName     *string                                                      `json:"requesterName,omitempty"`
	RequesterEmail    *string                                                      `json:"requesterEmail,omitempty"`
	Duration          *string                                                      `json:"duration,omitempty"`
	AccessType        string                                                       `json:"accessType"`
	RuleID            *string                                                      `json:"ruleId"`
	RuleName          *string                                                      `json:"ruleName,omitempty"`
	LinkedRecords     []PamAccessRequestAutoApprovedEventMetadataLinkedRecordsItem `json:"linkedRecords"`
	Conditions        []string                                                     `json:"conditions"`
}

type PamAccessRequestAutoApprovedEventMetadataLinkedRecordsItem struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

type LoginIdentityTlsCertAuthEventMetadata struct {
	IdentityID            string `json:"identityId"`
	IdentityTLSCertAuthID string `json:"identityTlsCertAuthId"`
	IdentityAccessTokenID string `json:"identityAccessTokenId"`
}

type LoginIdentityTlsCertAuthFailedEventMetadata struct {
	IdentityID *string `json:"identityId"`
	ReasonCode string  `json:"reasonCode"`
	Message    string  `json:"message"`
}

type AddIdentityTlsCertAuthEventMetadata struct {
	IdentityID                   string      `json:"identityId"`
	AllowedCommonNames           *string     `json:"allowedCommonNames,omitempty"`
	AllowedSubjectAltNames       []string    `json:"allowedSubjectAltNames,omitempty"`
	VerifyClientCertificateChain bool        `json:"verifyClientCertificateChain"`
	BindAccessTokenToCertificate bool        `json:"bindAccessTokenToCertificate"`
	AccessTokenTTL               int         `json:"accessTokenTTL"`
	AccessTokenMaxTTL            int         `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit      int         `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs        []TrustedIp `json:"accessTokenTrustedIps"`
}

type DeleteIdentityTlsCertAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type UpdateIdentityTlsCertAuthEventMetadata struct {
	IdentityID                   string      `json:"identityId"`
	AllowedCommonNames           *string     `json:"allowedCommonNames,omitempty"`
	AllowedSubjectAltNames       []string    `json:"allowedSubjectAltNames,omitempty"`
	VerifyClientCertificateChain *bool       `json:"verifyClientCertificateChain,omitempty"`
	BindAccessTokenToCertificate *bool       `json:"bindAccessTokenToCertificate,omitempty"`
	AccessTokenTTL               *int        `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL            *int        `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenNumUsesLimit      *int        `json:"accessTokenNumUsesLimit,omitempty"`
	AccessTokenTrustedIPs        []TrustedIp `json:"accessTokenTrustedIps,omitempty"`
}

type GetIdentityTlsCertAuthEventMetadata struct {
	IdentityID string `json:"identityId"`
}

type IssueCertEventMetadata struct {
	CAID         string `json:"caId"`
	Dn           string `json:"dn"`
	SerialNumber string `json:"serialNumber"`
}

type ImportCertEventMetadata struct {
	CertID               string  `json:"certId"`
	Cn                   string  `json:"cn"`
	SerialNumber         string  `json:"serialNumber"`
	ApplicationID        *string `json:"applicationId,omitempty"`
	ApplicationName      *string `json:"applicationName,omitempty"`
	CertificateProfileID *string `json:"certificateProfileId,omitempty"`
	ProfileName          *string `json:"profileName,omitempty"`
	CAID                 *string `json:"caId,omitempty"`
	CAName               *string `json:"caName,omitempty"`
	HasCsr               *bool   `json:"hasCsr,omitempty"`
}

type SignCertEventMetadata struct {
	CAID         string `json:"caId"`
	Dn           string `json:"dn"`
	SerialNumber string `json:"serialNumber"`
}

type GetCertEventMetadata struct {
	CertID          string  `json:"certId"`
	Cn              string  `json:"cn"`
	SerialNumber    string  `json:"serialNumber"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type DeleteCertEventMetadata struct {
	CertID             string  `json:"certId"`
	Cn                 string  `json:"cn"`
	FriendlyName       *string `json:"friendlyName,omitempty"`
	SerialNumber       string  `json:"serialNumber"`
	NotAfter           string  `json:"notAfter"`
	Source             string  `json:"source"`
	StatusAtDeletion   string  `json:"statusAtDeletion"`
	ApplicationID      *string `json:"applicationId,omitempty"`
	ApplicationName    *string `json:"applicationName,omitempty"`
	ApprovalRequestID  *string `json:"approvalRequestId,omitempty"`
	ApprovalPolicyName *string `json:"approvalPolicyName,omitempty"`
	RequesterName      *string `json:"requesterName,omitempty"`
	RequesterEmail     *string `json:"requesterEmail,omitempty"`
}

type RevokeCertEventMetadata struct {
	CertID                 string  `json:"certId"`
	Cn                     string  `json:"cn"`
	SerialNumber           string  `json:"serialNumber"`
	ApplicationID          *string `json:"applicationId,omitempty"`
	ApplicationName        *string `json:"applicationName,omitempty"`
	RevocationReason       *string `json:"revocationReason,omitempty"`
	ApprovalRequestID      *string `json:"approvalRequestId,omitempty"`
	RequesterName          *string `json:"requesterName,omitempty"`
	RequesterEmail         *string `json:"requesterEmail,omitempty"`
	CrlWarning             *string `json:"crlWarning,omitempty"`
	Source                 *string `json:"source,omitempty"`
	RevokedThroughCertID   *string `json:"revokedThroughCertId,omitempty"`
	RevokedThroughCertName *string `json:"revokedThroughCertName,omitempty"`
}

type RequestCertRevocationEventMetadata struct {
	CertID             string  `json:"certId"`
	Cn                 string  `json:"cn"`
	SerialNumber       string  `json:"serialNumber"`
	ApplicationID      *string `json:"applicationId,omitempty"`
	ApplicationName    *string `json:"applicationName,omitempty"`
	RevocationReason   string  `json:"revocationReason"`
	ApprovalRequestID  string  `json:"approvalRequestId"`
	RequesterName      string  `json:"requesterName"`
	RequesterEmail     string  `json:"requesterEmail"`
	ApprovalPolicyID   string  `json:"approvalPolicyId"`
	ApprovalPolicyName string  `json:"approvalPolicyName"`
}

type CertRevocationFailedEventMetadata struct {
	CertID            string  `json:"certId"`
	Cn                string  `json:"cn"`
	SerialNumber      string  `json:"serialNumber"`
	ApplicationID     string  `json:"applicationId"`
	ApplicationName   *string `json:"applicationName,omitempty"`
	RevocationReason  string  `json:"revocationReason"`
	ApprovalRequestID string  `json:"approvalRequestId"`
	RequesterName     string  `json:"requesterName"`
	RequesterEmail    string  `json:"requesterEmail"`
	Error             string  `json:"error"`
}

type RequestCertDeletionEventMetadata struct {
	CertID             string  `json:"certId"`
	Cn                 string  `json:"cn"`
	FriendlyName       *string `json:"friendlyName,omitempty"`
	SerialNumber       string  `json:"serialNumber"`
	ApplicationID      *string `json:"applicationId,omitempty"`
	ApplicationName    *string `json:"applicationName,omitempty"`
	ApprovalRequestID  string  `json:"approvalRequestId"`
	RequesterName      string  `json:"requesterName"`
	RequesterEmail     string  `json:"requesterEmail"`
	ApprovalPolicyID   string  `json:"approvalPolicyId"`
	ApprovalPolicyName string  `json:"approvalPolicyName"`
}

type CertDeletionFailedEventMetadata struct {
	CertID             string  `json:"certId"`
	Cn                 string  `json:"cn"`
	FriendlyName       *string `json:"friendlyName,omitempty"`
	SerialNumber       string  `json:"serialNumber"`
	ApplicationID      string  `json:"applicationId"`
	ApplicationName    *string `json:"applicationName,omitempty"`
	ApprovalRequestID  string  `json:"approvalRequestId"`
	ApprovalPolicyName *string `json:"approvalPolicyName,omitempty"`
	RequesterName      string  `json:"requesterName"`
	RequesterEmail     *string `json:"requesterEmail,omitempty"`
	Error              string  `json:"error"`
}

type AssignCertToApplicationEventMetadata struct {
	CertID          string `json:"certId"`
	Cn              string `json:"cn"`
	SerialNumber    string `json:"serialNumber"`
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
}

type GetCertBodyEventMetadata struct {
	CertID          string  `json:"certId"`
	Cn              string  `json:"cn"`
	SerialNumber    string  `json:"serialNumber"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type GetCertPrivateKeyEventMetadata struct {
	CertID          string  `json:"certId"`
	Cn              string  `json:"cn"`
	SerialNumber    string  `json:"serialNumber"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type GetCertBundleEventMetadata struct {
	CertID          string  `json:"certId"`
	Cn              string  `json:"cn"`
	SerialNumber    string  `json:"serialNumber"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type GetCertPkcs12EventMetadata struct {
	CertID          string  `json:"certId"`
	Cn              string  `json:"cn"`
	SerialNumber    string  `json:"serialNumber"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type CreatePkiAlertEventMetadata struct {
	PkiAlertID      string  `json:"pkiAlertId"`
	PkiCollectionID *string `json:"pkiCollectionId,omitempty"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
	Name            string  `json:"name"`
	AlertBefore     *string `json:"alertBefore,omitempty"`
	EventType       string  `json:"eventType"`
	RecipientEmails *string `json:"recipientEmails,omitempty"`
}

type GetPkiAlertEventMetadata struct {
	PkiAlertID      string  `json:"pkiAlertId"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type UpdatePkiAlertEventMetadata struct {
	PkiAlertID      string  `json:"pkiAlertId"`
	PkiCollectionID *string `json:"pkiCollectionId,omitempty"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
	Name            *string `json:"name,omitempty"`
	AlertBefore     *string `json:"alertBefore,omitempty"`
	EventType       *string `json:"eventType,omitempty"`
	RecipientEmails *string `json:"recipientEmails,omitempty"`
}

type DeletePkiAlertEventMetadata struct {
	PkiAlertID      string  `json:"pkiAlertId"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type CreatePkiCollectionEventMetadata struct {
	PkiCollectionID string `json:"pkiCollectionId"`
	Name            string `json:"name"`
}

type GetPkiCollectionEventMetadata struct {
	PkiCollectionID string `json:"pkiCollectionId"`
}

type UpdatePkiCollectionEventMetadata struct {
	PkiCollectionID string  `json:"pkiCollectionId"`
	Name            *string `json:"name,omitempty"`
}

type DeletePkiCollectionEventMetadata struct {
	PkiCollectionID string `json:"pkiCollectionId"`
}

type GetPkiCollectionItemsEventMetadata struct {
	PkiCollectionID string `json:"pkiCollectionId"`
}

type AddPkiCollectionItemEventMetadata struct {
	PkiCollectionItemID string `json:"pkiCollectionItemId"`
	PkiCollectionID     string `json:"pkiCollectionId"`
	Type                string `json:"type"`
	ItemID              string `json:"itemId"`
}

type DeletePkiCollectionItemEventMetadata struct {
	PkiCollectionItemID string `json:"pkiCollectionItemId"`
	PkiCollectionID     string `json:"pkiCollectionId"`
}

type CreateCertificateInventoryViewEventMetadata struct {
	ViewID          string         `json:"viewId"`
	Name            string         `json:"name"`
	Filters         map[string]any `json:"filters,omitempty"`
	Columns         []string       `json:"columns,omitempty"`
	IsShared        *bool          `json:"isShared,omitempty"`
	ApplicationID   *string        `json:"applicationId,omitempty"`
	ApplicationName *string        `json:"applicationName,omitempty"`
}

type UpdateCertificateInventoryViewEventMetadata struct {
	ViewID          string         `json:"viewId"`
	Name            *string        `json:"name,omitempty"`
	Filters         map[string]any `json:"filters,omitempty"`
	Columns         []string       `json:"columns,omitempty"`
	IsShared        *bool          `json:"isShared,omitempty"`
	ApplicationID   *string        `json:"applicationId,omitempty"`
	ApplicationName *string        `json:"applicationName,omitempty"`
}

type DeleteCertificateInventoryViewEventMetadata struct {
	ViewID          string  `json:"viewId"`
	Name            string  `json:"name"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type CreatePkiSubscriberEventMetadata struct {
	PkiSubscriberID         string   `json:"pkiSubscriberId"`
	CAID                    *string  `json:"caId,omitempty"`
	Name                    string   `json:"name"`
	CommonName              string   `json:"commonName"`
	TTL                     *string  `json:"ttl,omitempty"`
	SubjectAlternativeNames []string `json:"subjectAlternativeNames"`
	KeyUsages               []string `json:"keyUsages"`
	ExtendedKeyUsages       []string `json:"extendedKeyUsages"`
}

type UpdatePkiSubscriberEventMetadata struct {
	PkiSubscriberID         string   `json:"pkiSubscriberId"`
	CAID                    *string  `json:"caId,omitempty"`
	Name                    *string  `json:"name,omitempty"`
	CommonName              *string  `json:"commonName,omitempty"`
	TTL                     *string  `json:"ttl,omitempty"`
	SubjectAlternativeNames []string `json:"subjectAlternativeNames,omitempty"`
	KeyUsages               []string `json:"keyUsages,omitempty"`
	ExtendedKeyUsages       []string `json:"extendedKeyUsages,omitempty"`
}

type DeletePkiSubscriberEventMetadata struct {
	PkiSubscriberID string `json:"pkiSubscriberId"`
	Name            string `json:"name"`
}

type GetPkiSubscriberEventMetadata struct {
	PkiSubscriberID string `json:"pkiSubscriberId"`
	Name            string `json:"name"`
}

type IssuePkiSubscriberCertEventMetadata struct {
	SubscriberID string  `json:"subscriberId"`
	Name         string  `json:"name"`
	SerialNumber *string `json:"serialNumber,omitempty"`
}

type AutomatedRenewPkiSubscriberCertEventMetadata struct {
	SubscriberID string `json:"subscriberId"`
	Name         string `json:"name"`
}

type AutomatedRenewCertificateEventMetadata struct {
	CertificateID        string  `json:"certificateId"`
	NewCertificateID     *string `json:"newCertificateId,omitempty"`
	CertificateRequestID *string `json:"certificateRequestId,omitempty"`
	CommonName           string  `json:"commonName"`
	ApplicationID        *string `json:"applicationId,omitempty"`
	ApplicationName      *string `json:"applicationName,omitempty"`
	ProfileID            string  `json:"profileId"`
	RenewBeforeDays      string  `json:"renewBeforeDays"`
	ProfileName          string  `json:"profileName"`
	Status               string  `json:"status"`
	SerialNumber         *string `json:"serialNumber,omitempty"`
}

type AutomatedRenewCertificateFailedEventMetadata struct {
	CertificateID   string  `json:"certificateId"`
	CommonName      string  `json:"commonName"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
	ProfileID       string  `json:"profileId"`
	RenewBeforeDays string  `json:"renewBeforeDays"`
	ProfileName     string  `json:"profileName"`
	Error           string  `json:"error"`
}

type CertificateIssuanceFailedEventMetadata struct {
	SuppressedRepeats     *int    `json:"suppressedRepeats,omitempty"`
	SuppressedFrom        *string `json:"suppressedFrom,omitempty"`
	SuppressedUntil       *string `json:"suppressedUntil,omitempty"`
	Operation             string  `json:"operation"`
	EnrollmentType        *string `json:"enrollmentType,omitempty"`
	CertificateProfileID  *string `json:"certificateProfileId,omitempty"`
	ProfileName           *string `json:"profileName,omitempty"`
	CAID                  *string `json:"caId,omitempty"`
	CAName                *string `json:"caName,omitempty"`
	CertificateRequestID  *string `json:"certificateRequestId,omitempty"`
	OriginalCertificateID *string `json:"originalCertificateId,omitempty"`
	CommonName            *string `json:"commonName,omitempty"`
	ApplicationID         *string `json:"applicationId,omitempty"`
	ApplicationName       *string `json:"applicationName,omitempty"`
	ApprovalRequestID     *string `json:"approvalRequestId,omitempty"`
	ApprovalPolicyName    *string `json:"approvalPolicyName,omitempty"`
	RequesterName         *string `json:"requesterName,omitempty"`
	RequesterEmail        *string `json:"requesterEmail,omitempty"`
	ErrorName             string  `json:"errorName"`
	Error                 string  `json:"error"`
}

type SignPkiSubscriberCertEventMetadata struct {
	SubscriberID string `json:"subscriberId"`
	Name         string `json:"name"`
	SerialNumber string `json:"serialNumber"`
}

type ListPkiSubscriberCertsEventMetadata struct {
	SubscriberID string `json:"subscriberId"`
	Name         string `json:"name"`
	ProjectID    string `json:"projectId"`
}

type GetSubscriberActiveCertBundleEventMetadata struct {
	SubscriberID string `json:"subscriberId"`
	Name         string `json:"name"`
	CertID       string `json:"certId"`
	SerialNumber string `json:"serialNumber"`
}

type DeleteCertificatePolicyEventMetadata struct {
	CertificatePolicyID string `json:"certificatePolicyId"`
	Name                string `json:"name"`
}

type GetCertificatePolicyEventMetadata struct {
	CertificatePolicyID string `json:"certificatePolicyId"`
	Name                string `json:"name"`
}

type ListCertificatePoliciesEventMetadata struct {
	ProjectID string `json:"projectId"`
}

type CreateCertificateProfileEventMetadata struct {
	CertificateProfileID string `json:"certificateProfileId"`
	Name                 string `json:"name"`
	ProjectID            string `json:"projectId"`
	EnrollmentType       string `json:"enrollmentType"`
	IssuerType           string `json:"issuerType"`
}

type UpdateCertificateProfileEventMetadata struct {
	CertificateProfileID string `json:"certificateProfileId"`
	Name                 string `json:"name"`
}

type DeleteCertificateProfileEventMetadata struct {
	CertificateProfileID string `json:"certificateProfileId"`
	Name                 string `json:"name"`
}

type CreatePkiApplicationEventMetadata struct {
	ApplicationID string   `json:"applicationId"`
	Name          string   `json:"name"`
	ProfileIDs    []string `json:"profileIds,omitempty"`
}

type UpdatePkiApplicationEventMetadata struct {
	ApplicationID string `json:"applicationId"`
	Name          string `json:"name"`
}

type DeletePkiApplicationEventMetadata struct {
	ApplicationID string `json:"applicationId"`
	Name          string `json:"name"`
}

type GetPkiApplicationEventMetadata struct {
	ApplicationID string `json:"applicationId"`
	Name          string `json:"name"`
}

type ListPkiApplicationsEventMetadata struct {
	ProjectID string `json:"projectId"`
}

type AttachPkiApplicationProfilesEventMetadata struct {
	ApplicationID   string   `json:"applicationId"`
	ApplicationName *string  `json:"applicationName,omitempty"`
	ProfileIDs      []string `json:"profileIds"`
}

type DetachPkiApplicationProfileEventMetadata struct {
	ApplicationID   string  `json:"applicationId"`
	ApplicationName *string `json:"applicationName,omitempty"`
	ProfileID       string  `json:"profileId"`
}

type AddPkiApplicationMemberEventMetadata struct {
	ApplicationID   string  `json:"applicationId"`
	ApplicationName *string `json:"applicationName,omitempty"`
	MembershipID    string  `json:"membershipId"`
	UserID          *string `json:"userId,omitempty"`
	UserName        *string `json:"userName,omitempty"`
	IdentityID      *string `json:"identityId,omitempty"`
	IdentityName    *string `json:"identityName,omitempty"`
	GroupID         *string `json:"groupId,omitempty"`
	GroupName       *string `json:"groupName,omitempty"`
	Role            string  `json:"role"`
}

type UpdatePkiApplicationMemberRoleEventMetadata struct {
	ApplicationID   string  `json:"applicationId"`
	ApplicationName *string `json:"applicationName,omitempty"`
	MembershipID    string  `json:"membershipId"`
	UserID          *string `json:"userId,omitempty"`
	UserName        *string `json:"userName,omitempty"`
	IdentityID      *string `json:"identityId,omitempty"`
	IdentityName    *string `json:"identityName,omitempty"`
	GroupID         *string `json:"groupId,omitempty"`
	GroupName       *string `json:"groupName,omitempty"`
	Role            string  `json:"role"`
}

type RemovePkiApplicationMemberEventMetadata struct {
	ApplicationID   string  `json:"applicationId"`
	ApplicationName *string `json:"applicationName,omitempty"`
	MembershipID    string  `json:"membershipId"`
	UserID          *string `json:"userId,omitempty"`
	UserName        *string `json:"userName,omitempty"`
	IdentityID      *string `json:"identityId,omitempty"`
	IdentityName    *string `json:"identityName,omitempty"`
	GroupID         *string `json:"groupId,omitempty"`
	GroupName       *string `json:"groupName,omitempty"`
}

type ListPkiApplicationMembersEventMetadata struct {
	ApplicationID   string  `json:"applicationId"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type GetPkiApplicationEnrollmentEventMetadata struct {
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
	ProfileID       string `json:"profileId"`
}

type SetPkiApplicationApiEnrollmentEventMetadata struct {
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
	ProfileID       string `json:"profileId"`
	AutoRenew       bool   `json:"autoRenew"`
	RenewBeforeDays *int   `json:"renewBeforeDays"`
}

type ClearPkiApplicationApiEnrollmentEventMetadata struct {
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
	ProfileID       string `json:"profileId"`
}

type SetPkiApplicationEstEnrollmentEventMetadata struct {
	ApplicationID                string `json:"applicationId"`
	ApplicationName              string `json:"applicationName"`
	ProfileID                    string `json:"profileId"`
	DisableBootstrapCAValidation bool   `json:"disableBootstrapCaValidation"`
}

type ClearPkiApplicationEstEnrollmentEventMetadata struct {
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
	ProfileID       string `json:"profileId"`
}

type GetCertManagerInstanceStateEventMetadata struct {
	ActiveProjectID *string `json:"activeProjectId"`
	ProjectCount    int     `json:"projectCount"`
	IsMultiInstance bool    `json:"isMultiInstance"`
}

type SetCertManagerActiveProjectEventMetadata struct {
	ActiveProjectID         string  `json:"activeProjectId"`
	PreviousActiveProjectID *string `json:"previousActiveProjectId"`
	ProjectName             string  `json:"projectName"`
}

type InviteCertManagerUsersEventMetadata struct {
	Emails        []string `json:"emails"`
	Usernames     []string `json:"usernames"`
	UserIDs       []string `json:"userIds"`
	MembershipIDs []string `json:"membershipIds"`
	RoleSlugs     []string `json:"roleSlugs,omitempty"`
}

type UpdateCertManagerUserEventMetadata struct {
	UserID string   `json:"userId"`
	Roles  []string `json:"roles"`
}

type RemoveCertManagerUserEventMetadata struct {
	UserID       string `json:"userId"`
	MembershipID string `json:"membershipId"`
}

type RemoveCertManagerUsersBatchEventMetadata struct {
	Emails        []string `json:"emails"`
	Usernames     []string `json:"usernames"`
	UserIDs       []string `json:"userIds"`
	MembershipIDs []string `json:"membershipIds"`
}

type AddCertManagerIdentityEventMetadata struct {
	IdentityID   string   `json:"identityId"`
	MembershipID string   `json:"membershipId"`
	Roles        []string `json:"roles"`
}

type UpdateCertManagerIdentityEventMetadata struct {
	IdentityID   string   `json:"identityId"`
	MembershipID string   `json:"membershipId"`
	Roles        []string `json:"roles"`
}

type RemoveCertManagerIdentityEventMetadata struct {
	IdentityID   string `json:"identityId"`
	MembershipID string `json:"membershipId"`
}

type AddCertManagerGroupEventMetadata struct {
	GroupID      string   `json:"groupId"`
	MembershipID string   `json:"membershipId"`
	Roles        []string `json:"roles"`
}

type UpdateCertManagerGroupEventMetadata struct {
	GroupID      string   `json:"groupId"`
	MembershipID string   `json:"membershipId"`
	Roles        []string `json:"roles"`
}

type RemoveCertManagerGroupEventMetadata struct {
	GroupID      string `json:"groupId"`
	MembershipID string `json:"membershipId"`
}

type GetCertificateProfileEventMetadata struct {
	CertificateProfileID string `json:"certificateProfileId"`
	Name                 string `json:"name"`
}

type ListCertificateProfilesEventMetadata struct {
	ProjectID string `json:"projectId"`
}

type IssueCertificateFromProfileEventMetadata struct {
	CertificateProfileID string  `json:"certificateProfileId"`
	CertificateID        string  `json:"certificateId"`
	CertificateRequestID string  `json:"certificateRequestId"`
	CommonName           string  `json:"commonName"`
	ProfileName          string  `json:"profileName"`
	Status               string  `json:"status"`
	SerialNumber         *string `json:"serialNumber,omitempty"`
	ApplicationID        *string `json:"applicationId,omitempty"`
	ApplicationName      *string `json:"applicationName,omitempty"`
}

type SignCertificateFromProfileEventMetadata struct {
	CertificateProfileID string  `json:"certificateProfileId"`
	CertificateID        string  `json:"certificateId"`
	CertificateRequestID string  `json:"certificateRequestId"`
	ProfileName          string  `json:"profileName"`
	CommonName           string  `json:"commonName"`
	Status               string  `json:"status"`
	SerialNumber         *string `json:"serialNumber,omitempty"`
	ApplicationID        *string `json:"applicationId,omitempty"`
	ApplicationName      *string `json:"applicationName,omitempty"`
}

type OrderCertificateFromProfileEventMetadata struct {
	CertificateProfileID string  `json:"certificateProfileId"`
	CertificateRequestID string  `json:"certificateRequestId"`
	CommonName           string  `json:"commonName"`
	ProfileName          string  `json:"profileName"`
	Status               string  `json:"status"`
	SerialNumber         *string `json:"serialNumber,omitempty"`
	ApplicationID        *string `json:"applicationId,omitempty"`
	ApplicationName      *string `json:"applicationName,omitempty"`
}

type GetCertificateProfileLatestActiveBundleEventMetadata struct {
	CertificateProfileID string `json:"certificateProfileId"`
	CertificateID        string `json:"certificateId"`
	CommonName           string `json:"commonName"`
	ProfileName          string `json:"profileName"`
	SerialNumber         string `json:"serialNumber"`
}

type RenewCertificateEventMetadata struct {
	OriginalCertificateID string                                              `json:"originalCertificateId"`
	NewCertificateID      string                                              `json:"newCertificateId"`
	CertificateRequestID  string                                              `json:"certificateRequestId"`
	ProfileName           string                                              `json:"profileName"`
	CommonName            string                                              `json:"commonName"`
	ApplicationID         *string                                             `json:"applicationId,omitempty"`
	ApplicationName       *string                                             `json:"applicationName,omitempty"`
	SerialNumber          *string                                             `json:"serialNumber,omitempty"`
	RenewalKeySource      string                                              `json:"renewalKeySource"`
	ExternalConfiguration *RenewCertificateEventMetadataExternalConfiguration `json:"externalConfiguration,omitempty"`
	ChangedAttributes     []RenewalChange                                     `json:"changedAttributes"`
	Status                *string                                             `json:"status,omitempty"`
	ApprovalRequestID     *string                                             `json:"approvalRequestId,omitempty"`
	ApprovalPolicyName    *string                                             `json:"approvalPolicyName,omitempty"`
	RequesterName         *string                                             `json:"requesterName,omitempty"`
	RequesterEmail        *string                                             `json:"requesterEmail,omitempty"`
}

type RenewCertificateEventMetadataExternalConfiguration struct {
	Reissue *bool `json:"reissue,omitempty"`
}

type RenewalChange struct {
	Field string `json:"field"`
	From  string `json:"from"`
	To    string `json:"to"`
}

type GetPkiSigningOperationsEventMetadata struct {
	SignerID   string `json:"signerId"`
	SignerName string `json:"signerName"`
	Count      int    `json:"count"`
}

type GetPkiSigningOperationEventMetadata struct {
	SignerID    string `json:"signerId"`
	SignerName  string `json:"signerName"`
	OperationID string `json:"operationId"`
}

type UpdateCertificateRenewalConfigEventMetadata struct {
	CertificateID   string  `json:"certificateId"`
	RenewBeforeDays string  `json:"renewBeforeDays"`
	CommonName      string  `json:"commonName"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type UpdateCertificateMetadataEventMetadata struct {
	CertificateID   string                                               `json:"certificateId"`
	CommonName      string                                               `json:"commonName"`
	ApplicationID   *string                                              `json:"applicationId,omitempty"`
	ApplicationName *string                                              `json:"applicationName,omitempty"`
	Metadata        []UpdateCertificateMetadataEventMetadataMetadataItem `json:"metadata"`
}

type UpdateCertificateMetadataEventMetadataMetadataItem struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type UpdateCertificateCleanupConfigEventMetadata struct {
	ProjectID                string `json:"projectId"`
	IsEnabled                bool   `json:"isEnabled"`
	PostExpiryRetentionDays  int    `json:"postExpiryRetentionDays"`
	SkipCertsWithActiveSyncs bool   `json:"skipCertsWithActiveSyncs"`
}

type CertificateCleanupCompletedEventMetadata struct {
	DeletedCount             int      `json:"deletedCount"`
	CertificateSerialNumbers []string `json:"certificateSerialNumbers"`
}

type DisableCertificateRenewalConfigEventMetadata struct {
	CertificateID   string  `json:"certificateId"`
	CommonName      string  `json:"commonName"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type CreateCertificateRequestEventMetadata struct {
	CertificateRequestID string  `json:"certificateRequestId"`
	ProfileID            *string `json:"profileId,omitempty"`
	CAID                 *string `json:"caId,omitempty"`
	CommonName           *string `json:"commonName,omitempty"`
}

type GetCertificateRequestEventMetadata struct {
	CertificateRequestID string  `json:"certificateRequestId"`
	ApplicationID        *string `json:"applicationId,omitempty"`
	ApplicationName      *string `json:"applicationName,omitempty"`
	CommonName           *string `json:"commonName,omitempty"`
	Status               *string `json:"status,omitempty"`
	SerialNumber         *string `json:"serialNumber,omitempty"`
}

type GetCertificateFromRequestEventMetadata struct {
	CertificateRequestID string  `json:"certificateRequestId"`
	CertificateID        *string `json:"certificateId,omitempty"`
}

type TriggerCertificateRequestValidationEventMetadata struct {
	CertificateRequestID string  `json:"certificateRequestId"`
	CommonName           *string `json:"commonName,omitempty"`
	ApplicationID        *string `json:"applicationId,omitempty"`
	ApplicationName      *string `json:"applicationName,omitempty"`
	Status               string  `json:"status"`
	OrderStatus          *string `json:"orderStatus,omitempty"`
}

type CancelCertificateRequestEventMetadata struct {
	CertificateRequestID   string  `json:"certificateRequestId"`
	ApplicationID          *string `json:"applicationId,omitempty"`
	ApplicationName        *string `json:"applicationName,omitempty"`
	CommonName             *string `json:"commonName,omitempty"`
	Cancelled              bool    `json:"cancelled"`
	PreviousStatus         string  `json:"previousStatus"`
	PreviousPendingMessage *string `json:"previousPendingMessage"`
}

type ListCertificateRequestsEventMetadata struct {
	Offset                int      `json:"offset"`
	Limit                 int      `json:"limit"`
	Search                *string  `json:"search,omitempty"`
	Status                *string  `json:"status,omitempty"`
	Count                 int      `json:"count"`
	CertificateRequestIDs []string `json:"certificateRequestIds"`
}

type ListPkiResourceAccessEventMetadata struct {
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	ResourceName string `json:"resourceName"`
}

type GrantPkiResourceAccessEventMetadata struct {
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	ResourceName string `json:"resourceName"`
	MembershipID string `json:"membershipId"`
	TargetType   string `json:"targetType"`
	TargetID     string `json:"targetId"`
	TargetLabel  string `json:"targetLabel"`
	Role         string `json:"role"`
}

type UpdatePkiResourceAccessEventMetadata struct {
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	ResourceName string `json:"resourceName"`
	MembershipID string `json:"membershipId"`
	TargetType   string `json:"targetType"`
	TargetID     string `json:"targetId"`
	TargetLabel  string `json:"targetLabel"`
	Role         string `json:"role"`
}

type RevokePkiResourceAccessEventMetadata struct {
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	ResourceName string `json:"resourceName"`
	MembershipID string `json:"membershipId"`
	TargetType   string `json:"targetType"`
	TargetID     string `json:"targetId"`
	TargetLabel  string `json:"targetLabel"`
}

type CreateCaEventMetadata struct {
	KeySource                *string `json:"keySource,omitempty"`
	HsmConnectorID           *string `json:"hsmConnectorId,omitempty"`
	HsmConnectorName         *string `json:"hsmConnectorName,omitempty"`
	AppConnectionID          *string `json:"appConnectionId,omitempty"`
	AppConnectionName        *string `json:"appConnectionName,omitempty"`
	ExternalKeyID            *string `json:"externalKeyId,omitempty"`
	PostQuantumExternalKeyID *string `json:"postQuantumExternalKeyId,omitempty"`
	Region                   *string `json:"region,omitempty"`
	CAID                     string  `json:"caId"`
	Name                     string  `json:"name"`
	Dn                       *string `json:"dn,omitempty"`
	HasDeleteProtection      *bool   `json:"hasDeleteProtection,omitempty"`
	IsOcspEnabled            *bool   `json:"isOcspEnabled,omitempty"`
	CrlValidityDays          *int    `json:"crlValidityDays,omitempty"`
}

type GetCaEventMetadata struct {
	CAID string  `json:"caId"`
	Name string  `json:"name"`
	Dn   *string `json:"dn,omitempty"`
}

type GetCAsEventMetadata struct {
	CAIDs []string `json:"caIds"`
}

type UpdateCaEventMetadata struct {
	CAID                string  `json:"caId"`
	Name                string  `json:"name"`
	Dn                  *string `json:"dn,omitempty"`
	Status              string  `json:"status"`
	HasDeleteProtection *bool   `json:"hasDeleteProtection,omitempty"`
	IsOcspEnabled       *bool   `json:"isOcspEnabled,omitempty"`
	CrlValidityDays     *int    `json:"crlValidityDays,omitempty"`
}

type DeleteCaEventMetadata struct {
	KeySource                *string `json:"keySource,omitempty"`
	HsmConnectorID           *string `json:"hsmConnectorId,omitempty"`
	HsmConnectorName         *string `json:"hsmConnectorName,omitempty"`
	AppConnectionID          *string `json:"appConnectionId,omitempty"`
	AppConnectionName        *string `json:"appConnectionName,omitempty"`
	ExternalKeyID            *string `json:"externalKeyId,omitempty"`
	PostQuantumExternalKeyID *string `json:"postQuantumExternalKeyId,omitempty"`
	Region                   *string `json:"region,omitempty"`
	CAID                     string  `json:"caId"`
	Name                     string  `json:"name"`
	Dn                       *string `json:"dn,omitempty"`
}

type RenewCaEventMetadata struct {
	CAID string `json:"caId"`
	Dn   string `json:"dn"`
}

type ExportCertManagerProjectEventMetadata struct {
	SourceProjectID                string                                                                   `json:"sourceProjectId"`
	DestinationProjectID           string                                                                   `json:"destinationProjectId"`
	ExportedCertificateAuthorities int                                                                      `json:"exportedCertificateAuthorities"`
	RenamedCertificateAuthorities  []ExportCertManagerProjectEventMetadataRenamedCertificateAuthoritiesItem `json:"renamedCertificateAuthorities"`
	ExportedCertificatePolicies    int                                                                      `json:"exportedCertificatePolicies"`
	RenamedCertificatePolicies     []ExportCertManagerProjectEventMetadataRenamedCertificatePoliciesItem    `json:"renamedCertificatePolicies"`
	ExportedCertificateProfiles    int                                                                      `json:"exportedCertificateProfiles"`
	SkippedCertificateProfiles     int                                                                      `json:"skippedCertificateProfiles"`
	RenamedCertificateProfiles     []ExportCertManagerProjectEventMetadataRenamedCertificateProfilesItem    `json:"renamedCertificateProfiles"`
}

type ExportCertManagerProjectEventMetadataRenamedCertificateAuthoritiesItem struct {
	OriginalName string `json:"originalName"`
	NewName      string `json:"newName"`
}

type ExportCertManagerProjectEventMetadataRenamedCertificatePoliciesItem struct {
	OriginalName string `json:"originalName"`
	NewName      string `json:"newName"`
}

type ExportCertManagerProjectEventMetadataRenamedCertificateProfilesItem struct {
	OriginalSlug string `json:"originalSlug"`
	NewSlug      string `json:"newSlug"`
}

type GetCaCsrEventMetadata struct {
	CAID          string `json:"caId"`
	Dn            string `json:"dn"`
	MaxPathLength *int   `json:"maxPathLength,omitempty"`
}

type GetCaCertsEventMetadata struct {
	CAID string `json:"caId"`
	Dn   string `json:"dn"`
}

type GetCaCertEventMetadata struct {
	CAID string `json:"caId"`
	Dn   string `json:"dn"`
}

type SignIntermediateEventMetadata struct {
	CAID         string `json:"caId"`
	Dn           string `json:"dn"`
	SerialNumber string `json:"serialNumber"`
}

type ImportCaCertEventMetadata struct {
	CAID string `json:"caId"`
	Dn   string `json:"dn"`
}

type ImportCaCrossSignedCertEventMetadata struct {
	CAID                 string  `json:"caId"`
	CAName               string  `json:"caName"`
	Issuer               string  `json:"issuer"`
	SerialNumber         string  `json:"serialNumber"`
	NotAfter             string  `json:"notAfter"`
	ReplacedSerialNumber *string `json:"replacedSerialNumber,omitempty"`
}

type DeleteCaCrossSignedCertEventMetadata struct {
	CAID         string `json:"caId"`
	CAName       string `json:"caName"`
	Issuer       string `json:"issuer"`
	SerialNumber string `json:"serialNumber"`
	NotAfter     string `json:"notAfter"`
}

type GetCaCrlsEventMetadata struct {
	CAID string `json:"caId"`
	Dn   string `json:"dn"`
}

type RegenerateCaCrlEventMetadata struct {
	CAID       string `json:"caId"`
	CAName     string `json:"caName"`
	CrlID      string `json:"crlId"`
	CrlNumber  int    `json:"crlNumber"`
	ThisUpdate string `json:"thisUpdate"`
	NextUpdate string `json:"nextUpdate"`
	Trigger    string `json:"trigger"`
}

type GenerateCaCertificateEventMetadata struct {
	CAID         string  `json:"caId"`
	Dn           string  `json:"dn"`
	SerialNumber string  `json:"serialNumber"`
	ParentCAID   *string `json:"parentCaId,omitempty"`
}

type InstallCaCertVenafiEventMetadata struct {
	CAID string `json:"caId"`
	Dn   string `json:"dn"`
}

type InstallCaCertAdcsEventMetadata struct {
	CAID string `json:"caId"`
	Dn   string `json:"dn"`
}

type CreateCaSigningConfigEventMetadata struct {
	CAID              string `json:"caId"`
	Dn                string `json:"dn"`
	SigningConfigType string `json:"signingConfigType"`
}

type GetCaSigningConfigEventMetadata struct {
	CAID string `json:"caId"`
	Dn   string `json:"dn"`
}

type UpdateCaSigningConfigEventMetadata struct {
	CAID              string `json:"caId"`
	Dn                string `json:"dn"`
	SigningConfigType string `json:"signingConfigType"`
}

type GetCaAutoRenewalConfigEventMetadata struct {
	CAID string `json:"caId"`
	Dn   string `json:"dn"`
}

type UpdateCaAutoRenewalConfigEventMetadata struct {
	CAID               string `json:"caId"`
	Dn                 string `json:"dn"`
	AutoRenewalEnabled *bool  `json:"autoRenewalEnabled,omitempty"`
}

type GetCaCertificateTemplatesEventMetadata struct {
	CAID string `json:"caId"`
	Dn   string `json:"dn"`
}

type CreateCertificateTemplateEstConfigEventMetadata struct {
	CertificateTemplateID string `json:"certificateTemplateId"`
	IsEnabled             bool   `json:"isEnabled"`
}

type GetAzureAdCsTemplatesEventMetadata struct {
	CAID   string `json:"caId"`
	Amount int    `json:"amount"`
}

type GetAdcsTemplatesEventMetadata struct {
	CAID   string `json:"caId"`
	Amount int    `json:"amount"`
}

type UpdateCertificateTemplateEstConfigEventMetadata struct {
	CertificateTemplateID string `json:"certificateTemplateId"`
	IsEnabled             bool   `json:"isEnabled"`
}

type GetCertificateTemplateEstConfigEventMetadata struct {
	CertificateTemplateID string `json:"certificateTemplateId"`
}

type SetPkiApplicationAcmeEnrollmentEventMetadata struct {
	ApplicationID                string `json:"applicationId"`
	ApplicationName              string `json:"applicationName"`
	ProfileID                    string `json:"profileId"`
	SkipDNSOwnershipVerification bool   `json:"skipDnsOwnershipVerification"`
	SkipEabBinding               bool   `json:"skipEabBinding"`
}

type ClearPkiApplicationAcmeEnrollmentEventMetadata struct {
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
	ProfileID       string `json:"profileId"`
}

type RevealPkiApplicationAcmeEabSecretEventMetadata struct {
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
	ProfileID       string `json:"profileId"`
}

type RotatePkiApplicationAcmeEabSecretEventMetadata struct {
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
	ProfileID       string `json:"profileId"`
}

type SetPkiApplicationScepEnrollmentEventMetadata struct {
	ApplicationID            string  `json:"applicationId"`
	ApplicationName          string  `json:"applicationName"`
	ProfileID                string  `json:"profileId"`
	ChallengeType            string  `json:"challengeType"`
	SignRaWithCA             bool    `json:"signRaWithCa"`
	ValidationConnectionID   *string `json:"validationConnectionId,omitempty"`
	ValidationConnectionName *string `json:"validationConnectionName,omitempty"`
}

type ClearPkiApplicationScepEnrollmentEventMetadata struct {
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
	ProfileID       string `json:"profileId"`
}

type CreateAcmeAccountEventMetadata struct {
	AccountID           string   `json:"accountId"`
	PublicKeyThumbprint string   `json:"publicKeyThumbprint"`
	Emails              []string `json:"emails,omitempty"`
}

type RetrieveAcmeAccountEventMetadata struct {
	AccountID           string `json:"accountId"`
	PublicKeyThumbprint string `json:"publicKeyThumbprint"`
}

type CreateAcmeOrderEventMetadata struct {
	OrderID     string                                        `json:"orderId"`
	Identifiers []CreateAcmeOrderEventMetadataIdentifiersItem `json:"identifiers"`
}

type CreateAcmeOrderEventMetadataIdentifiersItem struct {
	Type     string `json:"type"`
	Value    string `json:"value"`
	Wildcard *bool  `json:"wildcard,omitempty"`
}

type FinalizeAcmeOrderEventMetadata struct {
	OrderID    string `json:"orderId"`
	CommonName string `json:"commonName"`
	Csr        string `json:"csr"`
}

type DownloadAcmeCertificateEventMetadata struct {
	OrderID       string `json:"orderId"`
	CertificateID string `json:"certificateId"`
	CommonName    string `json:"commonName"`
	SerialNumber  string `json:"serialNumber"`
}

type RespondToAcmeChallengeEventMetadata struct {
	ChallengeID string `json:"challengeId"`
	Type        string `json:"type"`
}

type PassedAcmeChallengeEventMetadata struct {
	ChallengeID string `json:"challengeId"`
	Type        string `json:"type"`
}

type AttemptAcmeChallengeEventMetadata struct {
	ChallengeID  string `json:"challengeId"`
	Type         string `json:"type"`
	RetryCount   int    `json:"retryCount"`
	ErrorMessage string `json:"errorMessage"`
}

type FailAcmeChallengeEventMetadata struct {
	ChallengeID  string `json:"challengeId"`
	Type         string `json:"type"`
	RetryCount   int    `json:"retryCount"`
	ErrorMessage string `json:"errorMessage"`
}

type ScepEnrollmentEventMetadata struct {
	ProfileID           string  `json:"profileId"`
	ProfileSlug         string  `json:"profileSlug"`
	TransactionID       string  `json:"transactionId"`
	CsrSubject          string  `json:"csrSubject"`
	ChallengeType       string  `json:"challengeType"`
	Status              string  `json:"status"`
	FailReason          *string `json:"failReason,omitempty"`
	IssuedCertificateID *string `json:"issuedCertificateId,omitempty"`
	IssuedSerialNumber  *string `json:"issuedSerialNumber,omitempty"`
	ClientIP            string  `json:"clientIp"`
}

type ScepRenewalEventMetadata struct {
	ProfileID                  string  `json:"profileId"`
	ProfileSlug                string  `json:"profileSlug"`
	TransactionID              string  `json:"transactionId"`
	CsrSubject                 string  `json:"csrSubject"`
	ExistingCertificateSerial  *string `json:"existingCertificateSerial,omitempty"`
	ExistingCertificateSubject *string `json:"existingCertificateSubject,omitempty"`
	Status                     string  `json:"status"`
	FailReason                 *string `json:"failReason,omitempty"`
	IssuedCertificateID        *string `json:"issuedCertificateId,omitempty"`
	IssuedSerialNumber         *string `json:"issuedSerialNumber,omitempty"`
	ClientIP                   string  `json:"clientIp"`
}

type ScepDynamicChallengeGeneratedEventMetadata struct {
	ProfileID       string  `json:"profileId"`
	ProfileSlug     string  `json:"profileSlug"`
	ExpiresAt       string  `json:"expiresAt"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type SetPkiApplicationMicrosoftAutoenrollmentEnrollmentEventMetadata struct {
	ApplicationID          string                                                                             `json:"applicationId"`
	ApplicationName        string                                                                             `json:"applicationName"`
	ProfileID              string                                                                             `json:"profileId"`
	ProfileName            string                                                                             `json:"profileName"`
	ServicePrincipalName   string                                                                             `json:"servicePrincipalName"`
	KeyVersion             int                                                                                `json:"keyVersion"`
	ConnectionID           string                                                                             `json:"connectionId"`
	ConnectionName         string                                                                             `json:"connectionName"`
	AllowedGroups          []SetPkiApplicationMicrosoftAutoenrollmentEnrollmentEventMetadataAllowedGroupsItem `json:"allowedGroups"`
	RenewBeforeDays        int                                                                                `json:"renewBeforeDays"`
	AllowAnyChannelBinding bool                                                                               `json:"allowAnyChannelBinding"`
	KeytabSource           string                                                                             `json:"keytabSource"`
	ReusedFromProfileID    *string                                                                            `json:"reusedFromProfileId,omitempty"`
	ReusedFromProfileName  *string                                                                            `json:"reusedFromProfileName,omitempty"`
}

type SetPkiApplicationMicrosoftAutoenrollmentEnrollmentEventMetadataAllowedGroupsItem struct {
	Sid  string `json:"sid"`
	Name string `json:"name"`
}

type ClearPkiApplicationMicrosoftAutoenrollmentEnrollmentEventMetadata struct {
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
	ProfileID       string `json:"profileId"`
	ProfileName     string `json:"profileName"`
}

type ReenrollPkiApplicationMicrosoftAutoenrollmentComputersEventMetadata struct {
	ApplicationID         string `json:"applicationId"`
	ApplicationName       string `json:"applicationName"`
	ProfileID             string `json:"profileId"`
	ProfileName           string `json:"profileName"`
	TemplateMajorRevision int    `json:"templateMajorRevision"`
}

type MicrosoftAutoenrollmentIssuanceEventMetadata struct {
	ApplicationID        string  `json:"applicationId"`
	ApplicationName      *string `json:"applicationName,omitempty"`
	ProfileID            string  `json:"profileId"`
	ProfileName          string  `json:"profileName"`
	ComputerName         string  `json:"computerName"`
	ComputerSid          string  `json:"computerSid"`
	DNSHostName          string  `json:"dnsHostName"`
	Result               string  `json:"result"`
	CertificateID        *string `json:"certificateId,omitempty"`
	SerialNumber         *string `json:"serialNumber,omitempty"`
	CertificateRequestID string  `json:"certificateRequestId"`
	RequestNumber        string  `json:"requestNumber"`
}

type MicrosoftAutoenrollmentRequestRefusedEventMetadata struct {
	ApplicationID     string  `json:"applicationId"`
	ApplicationName   *string `json:"applicationName,omitempty"`
	ProfileID         string  `json:"profileId"`
	ProfileName       string  `json:"profileName"`
	Reason            string  `json:"reason"`
	ComputerName      *string `json:"computerName,omitempty"`
	TicketServiceName *string `json:"ticketServiceName,omitempty"`
	TicketKeyVersion  *int    `json:"ticketKeyVersion,omitempty"`
	Message           *string `json:"message,omitempty"`
	SuppressedRepeats *int    `json:"suppressedRepeats,omitempty"`
	SuppressedFrom    *string `json:"suppressedFrom,omitempty"`
	SuppressedUntil   *string `json:"suppressedUntil,omitempty"`
}

type GetPkiSyncsEventMetadata struct {
	ProjectID string `json:"projectId"`
}

type GetPkiSyncEventMetadata struct {
	Destination     string  `json:"destination"`
	SyncID          string  `json:"syncId"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type GetPkiSyncCertificatesEventMetadata struct {
	SyncID          string   `json:"syncId"`
	Count           int      `json:"count"`
	CertificateIDs  []string `json:"certificateIds"`
	Destination     string   `json:"destination"`
	ApplicationID   *string  `json:"applicationId,omitempty"`
	ApplicationName *string  `json:"applicationName,omitempty"`
}

type CreatePkiSyncEventMetadata struct {
	PkiSyncID             string  `json:"pkiSyncId"`
	Name                  string  `json:"name"`
	Destination           string  `json:"destination"`
	ApplicationID         *string `json:"applicationId,omitempty"`
	ApplicationName       *string `json:"applicationName,omitempty"`
	ConnectionID          *string `json:"connectionId,omitempty"`
	ConnectionName        *string `json:"connectionName,omitempty"`
	TargetHost            *string `json:"targetHost,omitempty"`
	HasCredentials        *bool   `json:"hasCredentials,omitempty"`
	HasPostSyncCommand    *bool   `json:"hasPostSyncCommand,omitempty"`
	HasHealthCheckCommand *bool   `json:"hasHealthCheckCommand,omitempty"`
	HasFilters            *bool   `json:"hasFilters,omitempty"`
}

type UpdatePkiSyncEventMetadata struct {
	PkiSyncID             string  `json:"pkiSyncId"`
	Name                  string  `json:"name"`
	ApplicationID         *string `json:"applicationId,omitempty"`
	ApplicationName       *string `json:"applicationName,omitempty"`
	Destination           *string `json:"destination,omitempty"`
	ConnectionID          *string `json:"connectionId,omitempty"`
	ConnectionName        *string `json:"connectionName,omitempty"`
	TargetHost            *string `json:"targetHost,omitempty"`
	HasPostSyncCommand    *bool   `json:"hasPostSyncCommand,omitempty"`
	HasHealthCheckCommand *bool   `json:"hasHealthCheckCommand,omitempty"`
	HasFilters            *bool   `json:"hasFilters,omitempty"`
}

type DeletePkiSyncEventMetadata struct {
	PkiSyncID       string  `json:"pkiSyncId"`
	Name            string  `json:"name"`
	Destination     string  `json:"destination"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type PkiSyncSyncCertificatesEventMetadata struct {
	SyncID          string                                               `json:"syncId"`
	SyncMessage     *string                                              `json:"syncMessage"`
	JobID           string                                               `json:"jobId"`
	JobRanAt        time.Time                                            `json:"jobRanAt"`
	HealthCheck     *PkiSyncSyncCertificatesEventMetadataHealthCheck     `json:"healthCheck,omitempty"`
	PostSyncCommand *PkiSyncSyncCertificatesEventMetadataPostSyncCommand `json:"postSyncCommand,omitempty"`
}

type PkiSyncSyncCertificatesEventMetadataHealthCheck struct {
	Command string             `json:"command"`
	Result  *HostCommandResult `json:"result,omitempty"`
}

type HostCommandResult struct {
	Status        string  `json:"status"`
	ExitCode      *int    `json:"exitCode,omitempty"`
	TimedOut      *bool   `json:"timedOut,omitempty"`
	Failure       *string `json:"failure,omitempty"`
	DurationMs    int     `json:"durationMs"`
	Output        *string `json:"output,omitempty"`
	FailureDetail *string `json:"failureDetail,omitempty"`
	Error         *string `json:"error,omitempty"`
}

type PkiSyncSyncCertificatesEventMetadataPostSyncCommand struct {
	Command string             `json:"command"`
	Result  *HostCommandResult `json:"result,omitempty"`
}

type PkiSyncImportCertificatesEventMetadata struct {
	SyncID        string    `json:"syncId"`
	ImportMessage *string   `json:"importMessage"`
	JobID         string    `json:"jobId"`
	JobRanAt      time.Time `json:"jobRanAt"`
}

type PkiSyncTestHealthCheckEventMetadata struct {
	ConnectionID   string             `json:"connectionId"`
	ConnectionName string             `json:"connectionName"`
	Destination    string             `json:"destination"`
	Command        string             `json:"command"`
	Result         *HostCommandResult `json:"result,omitempty"`
}

type PkiSyncHealthCheckEventMetadata struct {
	SyncID      string             `json:"syncId"`
	SyncName    string             `json:"syncName"`
	Destination string             `json:"destination"`
	Command     string             `json:"command"`
	Result      *HostCommandResult `json:"result,omitempty"`
}

type PkiSyncRemoveCertificatesEventMetadata struct {
	SyncID        string    `json:"syncId"`
	RemoveMessage *string   `json:"removeMessage"`
	JobID         string    `json:"jobId"`
	JobRanAt      time.Time `json:"jobRanAt"`
}

type PkiSyncLinkCertificatesEventMetadata struct {
	PkiSyncID       string                                                 `json:"pkiSyncId"`
	Name            string                                                 `json:"name"`
	Count           int                                                    `json:"count"`
	Certificates    []PkiSyncLinkCertificatesEventMetadataCertificatesItem `json:"certificates"`
	ApplicationID   *string                                                `json:"applicationId,omitempty"`
	ApplicationName *string                                                `json:"applicationName,omitempty"`
}

type PkiSyncLinkCertificatesEventMetadataCertificatesItem struct {
	ID         string `json:"id"`
	CommonName string `json:"commonName"`
}

type PkiSyncUnlinkCertificatesEventMetadata struct {
	PkiSyncID              string                                                   `json:"pkiSyncId"`
	Name                   string                                                   `json:"name"`
	Count                  int                                                      `json:"count"`
	Certificates           []PkiSyncUnlinkCertificatesEventMetadataCertificatesItem `json:"certificates"`
	RemovedFromDestination *bool                                                    `json:"removedFromDestination,omitempty"`
	ApplicationID          *string                                                  `json:"applicationId,omitempty"`
	ApplicationName        *string                                                  `json:"applicationName,omitempty"`
}

type PkiSyncUnlinkCertificatesEventMetadataCertificatesItem struct {
	ID         string `json:"id"`
	CommonName string `json:"commonName"`
}

type PkiSyncSkipCertificateEventMetadata struct {
	PkiSyncID       string  `json:"pkiSyncId"`
	Name            string  `json:"name"`
	CertificateID   string  `json:"certificateId"`
	CommonName      string  `json:"commonName"`
	Reason          string  `json:"reason"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type PkiSyncSetDefaultCertificateEventMetadata struct {
	PkiSyncID       string  `json:"pkiSyncId"`
	Name            string  `json:"name"`
	CertificateID   string  `json:"certificateId"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type PkiSyncClearDefaultCertificateEventMetadata struct {
	PkiSyncID       string  `json:"pkiSyncId"`
	Name            string  `json:"name"`
	ApplicationID   *string `json:"applicationId,omitempty"`
	ApplicationName *string `json:"applicationName,omitempty"`
}

type CreatePkiDiscoveryEventMetadata struct {
	DiscoveryID string `json:"discoveryId"`
	Name        string `json:"name"`
}

type UpdatePkiDiscoveryEventMetadata struct {
	DiscoveryID string `json:"discoveryId"`
	Name        string `json:"name"`
}

type DeletePkiDiscoveryEventMetadata struct {
	DiscoveryID string `json:"discoveryId"`
	Name        string `json:"name"`
}

type GetPkiDiscoveryEventMetadata struct {
	DiscoveryID string `json:"discoveryId"`
	Name        string `json:"name"`
}

type GetPkiDiscoveriesEventMetadata struct {
	Count int `json:"count"`
}

type TriggerPkiDiscoveryScanEventMetadata struct {
	DiscoveryID string `json:"discoveryId"`
	Name        string `json:"name"`
}

type GetPkiInstallationEventMetadata struct {
	InstallationID string  `json:"installationId"`
	Name           *string `json:"name,omitempty"`
}

type GetPkiInstallationsEventMetadata struct {
	Count int `json:"count"`
}

type UpdatePkiInstallationEventMetadata struct {
	InstallationID         string  `json:"installationId"`
	Name                   *string `json:"name,omitempty"`
	Type                   *string `json:"type,omitempty"`
	KeystorePasswordChange *string `json:"keystorePasswordChange,omitempty"`
}

type DeletePkiInstallationEventMetadata struct {
	InstallationID   string  `json:"installationId"`
	Name             *string `json:"name"`
	DiscoveryJobID   *string `json:"discoveryJobId,omitempty"`
	DiscoveryJobName *string `json:"discoveryJobName,omitempty"`
}

type CreateEnvironmentEventMetadata struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type GetEnvironmentEventMetadata struct {
	ID string `json:"id"`
}

type UpdateEnvironmentEventMetadata struct {
	OldName string `json:"oldName"`
	NewName string `json:"newName"`
	OldSlug string `json:"oldSlug"`
	NewSlug string `json:"newSlug"`
	OldPos  int    `json:"oldPos"`
	NewPos  int    `json:"newPos"`
}

type DeleteEnvironmentEventMetadata struct {
	Name       string `json:"name"`
	Slug       string `json:"slug"`
	HardDelete bool   `json:"hardDelete"`
}

type RestoreEnvironmentEventMetadata struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type AddProjectMemberEventMetadata struct {
	UserID string `json:"userId"`
	Email  string `json:"email"`
}

type AddBatchProjectMemberEventMetadata struct {
	Members []AddBatchProjectMemberEventMetadataMembersItem `json:"members"`
	Roles   []string                                        `json:"roles,omitempty"`
}

type AddBatchProjectMemberEventMetadataMembersItem struct {
	UserID string `json:"userId"`
	Email  string `json:"email"`
}

type RemoveProjectMemberEventMetadata struct {
	UserID string `json:"userId"`
	Email  string `json:"email"`
}

type GetProjectMemberPermissionAuditEventMetadata struct {
	TargetUserID string `json:"targetUserId"`
	MembershipID string `json:"membershipId"`
}

type CreateFolderEventMetadata struct {
	Environment string  `json:"environment"`
	FolderID    string  `json:"folderId"`
	FolderName  string  `json:"folderName"`
	FolderPath  string  `json:"folderPath"`
	Description *string `json:"description,omitempty"`
}

type UpdateFolderEventMetadata struct {
	Environment          string  `json:"environment"`
	FolderID             string  `json:"folderId"`
	OldFolderName        *string `json:"oldFolderName,omitempty"`
	NewFolderName        string  `json:"newFolderName"`
	NewFolderDescription *string `json:"newFolderDescription,omitempty"`
	FolderPath           string  `json:"folderPath"`
}

type DeleteFolderEventMetadata struct {
	Environment string `json:"environment"`
	FolderID    string `json:"folderId"`
	FolderName  string `json:"folderName"`
	FolderPath  string `json:"folderPath"`
}

type MoveFolderEventMetadata struct {
	FolderID               string `json:"folderId"`
	SourceEnvironment      string `json:"sourceEnvironment"`
	SourcePath             string `json:"sourcePath"`
	DestinationEnvironment string `json:"destinationEnvironment"`
	DestinationPath        string `json:"destinationPath"`
}

type CreateWebhookEventMetadata struct {
	WebhookID    string                                       `json:"webhookId"`
	Environment  string                                       `json:"environment"`
	SecretPath   string                                       `json:"secretPath"`
	IsDisabled   bool                                         `json:"isDisabled"`
	EventsFilter []CreateWebhookEventMetadataEventsFilterItem `json:"eventsFilter,omitempty"`
}

type CreateWebhookEventMetadataEventsFilterItem struct {
	EventName string `json:"eventName"`
}

type UpdateWebhookStatusEventMetadata struct {
	WebhookID    string                                             `json:"webhookId"`
	Environment  string                                             `json:"environment"`
	SecretPath   string                                             `json:"secretPath"`
	IsDisabled   bool                                               `json:"isDisabled"`
	EventsFilter []UpdateWebhookStatusEventMetadataEventsFilterItem `json:"eventsFilter,omitempty"`
}

type UpdateWebhookStatusEventMetadataEventsFilterItem struct {
	EventName string `json:"eventName"`
}

type DeleteWebhookEventMetadata struct {
	WebhookID   string `json:"webhookId"`
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
	IsDisabled  bool   `json:"isDisabled"`
}

type UpdateUserRoleEventMetadata struct {
	UserID  string `json:"userId"`
	Email   string `json:"email"`
	OldRole string `json:"oldRole"`
	NewRole string `json:"newRole"`
}

type UpdateUserDeniedPermissionsEventMetadata struct {
	UserID            string                                                          `json:"userId"`
	Email             string                                                          `json:"email"`
	DeniedPermissions []UpdateUserDeniedPermissionsEventMetadataDeniedPermissionsItem `json:"deniedPermissions"`
}

type UpdateUserDeniedPermissionsEventMetadataDeniedPermissionsItem struct {
	EnvironmentSlug string `json:"environmentSlug"`
	Ability         string `json:"ability"`
}

type AddProjectGroupEventMetadata struct {
	GroupID string   `json:"groupId"`
	Roles   []string `json:"roles"`
}

type UpdateProjectGroupEventMetadata struct {
	GroupID string   `json:"groupId"`
	Roles   []string `json:"roles"`
}

type RemoveProjectGroupEventMetadata struct {
	GroupID string `json:"groupId"`
}

type RevokeOrgProjectAccessEventMetadata struct {
	UserID     *string                                            `json:"userId,omitempty"`
	IdentityID *string                                            `json:"identityId,omitempty"`
	ProjectIDs []string                                           `json:"projectIds"`
	Resources  []RevokeOrgProjectAccessEventMetadataResourcesItem `json:"resources"`
	Reason     string                                             `json:"reason"`
	GroupID    *string                                            `json:"groupId,omitempty"`
}

type RevokeOrgProjectAccessEventMetadataResourcesItem struct {
	ProjectID    string `json:"projectId"`
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
}

type AddGroupToProjectEventMetadata struct {
	GroupID   string                                    `json:"groupId"`
	GroupName string                                    `json:"groupName"`
	Roles     []AddGroupToProjectEventMetadataRolesItem `json:"roles"`
}

type AddGroupToProjectEventMetadataRolesItem struct {
	Role                     string  `json:"role"`
	IsTemporary              bool    `json:"isTemporary"`
	TemporaryMode            *string `json:"temporaryMode,omitempty"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
}

type UpdateGroupProjectMembershipEventMetadata struct {
	GroupID   string                                               `json:"groupId"`
	GroupName string                                               `json:"groupName"`
	Roles     []UpdateGroupProjectMembershipEventMetadataRolesItem `json:"roles"`
}

type UpdateGroupProjectMembershipEventMetadataRolesItem struct {
	Role                     string  `json:"role"`
	IsTemporary              bool    `json:"isTemporary"`
	TemporaryMode            *string `json:"temporaryMode,omitempty"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
}

type RemoveGroupFromProjectEventMetadata struct {
	GroupID   string `json:"groupId"`
	GroupName string `json:"groupName"`
}

type OrgAdminAccessProjectEventMetadata struct {
	UserID      string  `json:"userId"`
	Username    string  `json:"username"`
	Email       string  `json:"email"`
	ProjectID   string  `json:"projectId"`
	ProjectName *string `json:"projectName,omitempty"`
}

type UpdateProjectWorkflowIntegrationConfigEventMetadata struct {
	ID                                 string `json:"id"`
	IntegrationID                      string `json:"integrationId"`
	Integration                        string `json:"integration"`
	IsAccessRequestNotificationEnabled bool   `json:"isAccessRequestNotificationEnabled"`
	AccessRequestChannels              any    `json:"accessRequestChannels,omitempty"`
	IsSecretRequestNotificationEnabled bool   `json:"isSecretRequestNotificationEnabled"`
	SecretRequestChannels              any    `json:"secretRequestChannels,omitempty"`
}

type GetProjectWorkflowIntegrationConfigEventMetadata struct {
	ID          string `json:"id"`
	Integration string `json:"integration"`
}

type GetProjectTemplatesEventMetadata struct {
	Count       int      `json:"count"`
	TemplateIDs []string `json:"templateIds"`
}

type GetProjectTemplateEventMetadata struct {
	TemplateID   string  `json:"templateId"`
	TemplateName *string `json:"templateName,omitempty"`
}

type CreateProjectTemplateEventMetadata struct {
	Name                     string                                                           `json:"name"`
	Type                     string                                                           `json:"type"`
	Description              *string                                                          `json:"description,omitempty"`
	Roles                    []CreateProjectTemplateEventMetadataRolesItem                    `json:"roles"`
	Environments             []CreateProjectTemplateEventMetadataEnvironmentsItem             `json:"environments,omitempty"`
	Users                    []CreateProjectTemplateEventMetadataUsersItem                    `json:"users,omitempty"`
	Groups                   []CreateProjectTemplateEventMetadataGroupsItem                   `json:"groups,omitempty"`
	Identities               []CreateProjectTemplateEventMetadataIdentitiesItem               `json:"identities,omitempty"`
	ProjectManagedIdentities []CreateProjectTemplateEventMetadataProjectManagedIdentitiesItem `json:"projectManagedIdentities,omitempty"`
}

type CreateProjectTemplateEventMetadataRolesItem struct {
	Slug        string           `json:"slug"`
	Name        string           `json:"name"`
	Permissions []map[string]any `json:"permissions"`
}

type CreateProjectTemplateEventMetadataEnvironmentsItem struct {
	Name     string `json:"name"`
	Slug     string `json:"slug"`
	Position int    `json:"position"`
}

type CreateProjectTemplateEventMetadataUsersItem struct {
	Username string   `json:"username"`
	Roles    []string `json:"roles"`
}

type CreateProjectTemplateEventMetadataGroupsItem struct {
	GroupSlug string   `json:"groupSlug"`
	Roles     []string `json:"roles"`
}

type CreateProjectTemplateEventMetadataIdentitiesItem struct {
	IdentityID string   `json:"identityId"`
	Roles      []string `json:"roles"`
}

type CreateProjectTemplateEventMetadataProjectManagedIdentitiesItem struct {
	Name  string   `json:"name"`
	Roles []string `json:"roles"`
}

type UpdateProjectTemplateEventMetadata struct {
	Name                     *string                                                          `json:"name,omitempty"`
	Type                     *string                                                          `json:"type,omitempty"`
	Description              *string                                                          `json:"description,omitempty"`
	Roles                    []UpdateProjectTemplateEventMetadataRolesItem                    `json:"roles,omitempty"`
	Environments             []UpdateProjectTemplateEventMetadataEnvironmentsItem             `json:"environments,omitempty"`
	Users                    []UpdateProjectTemplateEventMetadataUsersItem                    `json:"users,omitempty"`
	Groups                   []UpdateProjectTemplateEventMetadataGroupsItem                   `json:"groups,omitempty"`
	Identities               []UpdateProjectTemplateEventMetadataIdentitiesItem               `json:"identities,omitempty"`
	ProjectManagedIdentities []UpdateProjectTemplateEventMetadataProjectManagedIdentitiesItem `json:"projectManagedIdentities,omitempty"`
	TemplateID               string                                                           `json:"templateId"`
}

type UpdateProjectTemplateEventMetadataRolesItem struct {
	Slug        string           `json:"slug"`
	Name        string           `json:"name"`
	Permissions []map[string]any `json:"permissions"`
}

type UpdateProjectTemplateEventMetadataEnvironmentsItem struct {
	Name     string `json:"name"`
	Slug     string `json:"slug"`
	Position int    `json:"position"`
}

type UpdateProjectTemplateEventMetadataUsersItem struct {
	Username string   `json:"username"`
	Roles    []string `json:"roles"`
}

type UpdateProjectTemplateEventMetadataGroupsItem struct {
	GroupSlug string   `json:"groupSlug"`
	Roles     []string `json:"roles"`
}

type UpdateProjectTemplateEventMetadataIdentitiesItem struct {
	IdentityID string   `json:"identityId"`
	Roles      []string `json:"roles"`
}

type UpdateProjectTemplateEventMetadataProjectManagedIdentitiesItem struct {
	Name  string   `json:"name"`
	Roles []string `json:"roles"`
}

type DeleteProjectTemplateEventMetadata struct {
	TemplateID string `json:"templateId"`
}

type GetProjectPitCommitsEventMetadata struct {
	CommitCount       string  `json:"commitCount"`
	Environment       string  `json:"environment"`
	Path              string  `json:"path"`
	Offset            string  `json:"offset"`
	Limit             string  `json:"limit"`
	Search            *string `json:"search,omitempty"`
	Sort              string  `json:"sort"`
	FilteredActorID   *string `json:"filteredActorId,omitempty"`
	FilteredActorName *string `json:"filteredActorName,omitempty"`
	FilteredActorType *string `json:"filteredActorType,omitempty"`
}

type GetProjectPitCommitAuthorsEventMetadata struct {
	Environment string `json:"environment"`
	Path        string `json:"path"`
	AuthorCount string `json:"authorCount"`
}

type GetProjectPitCommitChangesEventMetadata struct {
	ChangesCount string `json:"changesCount"`
	CommitID     string `json:"commitId"`
}

type GetProjectPitCommitCountEventMetadata struct {
	Environment string `json:"environment"`
	Path        string `json:"path"`
	CommitCount string `json:"commitCount"`
}

type PitRollbackCommitEventMetadata struct {
	TargetCommitID string `json:"targetCommitId"`
	FolderID       string `json:"folderId"`
	DeepRollback   bool   `json:"deepRollback"`
	Message        string `json:"message"`
	TotalChanges   string `json:"totalChanges"`
	Environment    string `json:"environment"`
}

type PitRevertCommitEventMetadata struct {
	CommitID        string  `json:"commitId"`
	RevertCommitID  *string `json:"revertCommitId,omitempty"`
	ChangesReverted *string `json:"changesReverted,omitempty"`
}

type PitGetFolderStateEventMetadata struct {
	CommitID      string `json:"commitId"`
	FolderID      string `json:"folderId"`
	ResourceCount string `json:"resourceCount"`
}

type PitCompareFolderStatesEventMetadata struct {
	TargetCommitID string `json:"targetCommitId"`
	FolderID       string `json:"folderId"`
	DeepRollback   bool   `json:"deepRollback"`
	DiffsCount     string `json:"diffsCount"`
	Environment    string `json:"environment"`
	FolderPath     string `json:"folderPath"`
}

type PitProcessNewCommitRawEventMetadata struct {
	ProjectID    string  `json:"projectId"`
	Environment  string  `json:"environment"`
	SecretPath   string  `json:"secretPath"`
	Message      string  `json:"message"`
	ApprovalID   *string `json:"approvalId,omitempty"`
	ApprovalSlug *string `json:"approvalSlug,omitempty"`
	CommitID     *string `json:"commitId,omitempty"`
}

type ProjectCreateEventMetadata struct {
	Name string  `json:"name"`
	Slug *string `json:"slug,omitempty"`
	Type string  `json:"type"`
}

type ProjectUpdateEventMetadata struct {
	Name                      *string `json:"name,omitempty"`
	Description               *string `json:"description,omitempty"`
	AutoCapitalization        *bool   `json:"autoCapitalization,omitempty"`
	HasDeleteProtection       *bool   `json:"hasDeleteProtection,omitempty"`
	Slug                      *string `json:"slug,omitempty"`
	SecretSharing             *bool   `json:"secretSharing,omitempty"`
	PitVersionLimit           *int    `json:"pitVersionLimit,omitempty"`
	AuditLogsRetentionDays    *int    `json:"auditLogsRetentionDays,omitempty"`
	DefaultMembershipRoleSlug *string `json:"defaultMembershipRoleSlug,omitempty"`
}

type ProjectDeleteEventMetadata struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	SoftDelete  *bool      `json:"softDelete,omitempty"`
	HardDelete  *bool      `json:"hardDelete,omitempty"`
	DeleteAfter *time.Time `json:"deleteAfter,omitempty"`
}

type ProjectRestoreEventMetadata struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type ViewSecretManagementInsightsCalendarEventMetadata struct {
	ProjectID string `json:"projectId"`
	Month     int    `json:"month"`
	Year      int    `json:"year"`
}

type ViewSecretManagementInsightsAccessVolumeEventMetadata struct {
	ProjectID string `json:"projectId"`
}

type ViewSecretManagementInsightsUnusedAccessEventMetadata struct {
	ProjectID     string  `json:"projectId"`
	PrincipalType *string `json:"principalType,omitempty"`
	PrincipalID   *string `json:"principalId,omitempty"`
	PrincipalName *string `json:"principalName,omitempty"`
}

type ViewSecretManagementInsightsOrgAuthMethodDistributionEventMetadata struct {
	TotalFetches int `json:"totalFetches"`
}

type ViewSecretManagementInsightsAccessLocationsEventMetadata struct {
	ProjectID string `json:"projectId"`
	Days      int    `json:"days"`
}

type ViewInsightsAuthMethodsEventMetadata struct {
	ProjectID string `json:"projectId"`
	Days      int    `json:"days"`
}

type ViewSecretManagementInsightsSummaryEventMetadata struct {
	ProjectID string `json:"projectId"`
}

type ViewInsightsOrgSecretsDuplicationEventMetadata struct {
	GroupCount int `json:"groupCount"`
}

type ViewInsightsSecretsDuplicationEventMetadata struct {
	ProjectID string `json:"projectId"`
}

type ViewSecretManagementInsightsCountsEventMetadata struct {
	ProjectID string `json:"projectId"`
}

type ViewSecretManagementInsightsUsageEventMetadata struct {
	ActiveLeases int `json:"activeLeases"`
	Users        int `json:"users"`
	Identities   int `json:"identities"`
}

type ViewSecretManagementInsightsProjectWarningsEventMetadata struct {
	TotalProjects      int `json:"totalProjects"`
	ProjectsWithIssues int `json:"projectsWithIssues"`
	Offset             int `json:"offset"`
	Limit              int `json:"limit"`
}

type ProjectRoleCreateEventMetadata struct {
	RoleID      string  `json:"roleId"`
	Slug        string  `json:"slug"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
	Permissions string  `json:"permissions"`
}

type ProjectRoleUpdateEventMetadata struct {
	RoleID      string  `json:"roleId"`
	Slug        *string `json:"slug,omitempty"`
	Name        *string `json:"name,omitempty"`
	Description *string `json:"description,omitempty"`
	Permissions *string `json:"permissions,omitempty"`
}

type ProjectRoleDeleteEventMetadata struct {
	RoleID string `json:"roleId"`
	Slug   string `json:"slug"`
	Name   string `json:"name"`
}

type ProjectRoleListEventMetadata struct {
	ProjectID string `json:"projectId"`
}

type ProjectRoleGetEventMetadata struct {
	ProjectID string `json:"projectId"`
	Slug      string `json:"slug"`
}

type GetSecretRotationsEventMetadata struct {
	Type        *string  `json:"type,omitempty"`
	Count       int      `json:"count"`
	RotationIDs []string `json:"rotationIds"`
	SecretPath  *string  `json:"secretPath,omitempty"`
	Environment *string  `json:"environment,omitempty"`
}

type GetSecretRotationEventMetadata struct {
	Type        string `json:"type"`
	RotationID  string `json:"rotationId"`
	SecretPath  string `json:"secretPath"`
	Environment string `json:"environment"`
}

type GetSecretRotationCredentialsEventMetadata struct {
	Type        string `json:"type"`
	RotationID  string `json:"rotationId"`
	SecretPath  string `json:"secretPath"`
	Environment string `json:"environment"`
}

type CreateSecretRotationEventMetadata struct {
	Type                  string                                        `json:"type"`
	Name                  string                                        `json:"name"`
	ConnectionID          string                                        `json:"connectionId"`
	SecretPath            string                                        `json:"secretPath"`
	Environment           string                                        `json:"environment"`
	Parameters            map[string]any                                `json:"parameters"`
	SecretsMapping        map[string]any                                `json:"secretsMapping"`
	Description           *string                                       `json:"description,omitempty"`
	RotationInterval      *int                                          `json:"rotationInterval,omitempty"`
	IsAutoRotationEnabled *bool                                         `json:"isAutoRotationEnabled,omitempty"`
	RotateAtUtc           *CreateSecretRotationEventMetadataRotateAtUtc `json:"rotateAtUtc,omitempty"`
	TemporaryParameters   map[string]any                                `json:"temporaryParameters,omitempty"`
	RotationID            string                                        `json:"rotationId"`
}

type CreateSecretRotationEventMetadataRotateAtUtc struct {
	Hours   int `json:"hours"`
	Minutes int `json:"minutes"`
}

type UpdateSecretRotationEventMetadata struct {
	Name                  *string                                       `json:"name,omitempty"`
	Description           *string                                       `json:"description,omitempty"`
	IsAutoRotationEnabled *bool                                         `json:"isAutoRotationEnabled,omitempty"`
	Type                  string                                        `json:"type"`
	Parameters            map[string]any                                `json:"parameters,omitempty"`
	SecretsMapping        map[string]any                                `json:"secretsMapping,omitempty"`
	RotationInterval      *int                                          `json:"rotationInterval,omitempty"`
	RotateAtUtc           *UpdateSecretRotationEventMetadataRotateAtUtc `json:"rotateAtUtc,omitempty"`
	TemporaryParameters   map[string]any                                `json:"temporaryParameters,omitempty"`
	RotationID            string                                        `json:"rotationId"`
	RotationName          string                                        `json:"rotationName"`
}

type UpdateSecretRotationEventMetadataRotateAtUtc struct {
	Hours   int `json:"hours"`
	Minutes int `json:"minutes"`
}

type DeleteSecretRotationEventMetadata struct {
	Type                       string `json:"type"`
	RotationID                 string `json:"rotationId"`
	DeleteSecrets              bool   `json:"deleteSecrets"`
	RevokeGeneratedCredentials bool   `json:"revokeGeneratedCredentials"`
}

type MoveSecretRotationEventMetadata struct {
	Type                   string `json:"type"`
	RotationID             string `json:"rotationId"`
	SourceEnvironment      string `json:"sourceEnvironment"`
	SourceSecretPath       string `json:"sourceSecretPath"`
	DestinationEnvironment string `json:"destinationEnvironment"`
	DestinationSecretPath  string `json:"destinationSecretPath"`
}

type RotateSecretRotationEventMetadata struct {
	Type           string    `json:"type"`
	ConnectionID   string    `json:"connectionId"`
	Parameters     any       `json:"parameters,omitempty"`
	SecretsMapping any       `json:"secretsMapping,omitempty"`
	FolderID       string    `json:"folderId"`
	Status         string    `json:"status"`
	RotationID     string    `json:"rotationId"`
	JobID          *string   `json:"jobId,omitempty"`
	OccurredAt     time.Time `json:"occurredAt"`
	Message        *string   `json:"message,omitempty"`
}

type ReconcileSecretRotationEventMetadata struct {
	Type       string `json:"type"`
	RotationID string `json:"rotationId"`
	Reconciled bool   `json:"reconciled"`
}

type CheckSecretRotationCredentialsEventMetadata struct {
	Type         string  `json:"type"`
	RotationID   string  `json:"rotationId"`
	ConnectionID string  `json:"connectionId"`
	FolderID     string  `json:"folderId"`
	Success      bool    `json:"success"`
	ErrorMessage *string `json:"errorMessage,omitempty"`
}

type SecretScanningDataSourceListEventMetadata struct {
	Type          *string  `json:"type,omitempty"`
	Count         int      `json:"count"`
	DataSourceIDs []string `json:"dataSourceIds"`
}

type SecretScanningDataSourceGetEventMetadata struct {
	Type         string `json:"type"`
	DataSourceID string `json:"dataSourceId"`
}

type SecretScanningDataSourceCreateEventMetadata struct {
	Name                    string                                                  `json:"name"`
	Description             *string                                                 `json:"description,omitempty"`
	Type                    string                                                  `json:"type"`
	ConnectionID            *string                                                 `json:"connectionId,omitempty"`
	IsAutoScanEnabled       *bool                                                   `json:"isAutoScanEnabled,omitempty"`
	IsHistoricalScanEnabled *bool                                                   `json:"isHistoricalScanEnabled,omitempty"`
	IsScanNewCommitsEnabled *bool                                                   `json:"isScanNewCommitsEnabled,omitempty"`
	IsDiscoveryEnabled      *bool                                                   `json:"isDiscoveryEnabled,omitempty"`
	Config                  map[string]any                                          `json:"config"`
	DataSourceID            string                                                  `json:"dataSourceId"`
	Alerts                  []SecretScanningDataSourceCreateEventMetadataAlertsItem `json:"alerts,omitempty"`
}

type SecretScanningDataSourceCreateEventMetadataAlertsItem struct {
	EventType    string   `json:"eventType"`
	ChannelTypes []string `json:"channelTypes"`
}

type SecretScanningDataSourceUpdateEventMetadata struct {
	Name                    *string        `json:"name,omitempty"`
	Description             *string        `json:"description,omitempty"`
	Type                    string         `json:"type"`
	IsAutoScanEnabled       *bool          `json:"isAutoScanEnabled,omitempty"`
	IsHistoricalScanEnabled *bool          `json:"isHistoricalScanEnabled,omitempty"`
	IsScanNewCommitsEnabled *bool          `json:"isScanNewCommitsEnabled,omitempty"`
	IsDiscoveryEnabled      *bool          `json:"isDiscoveryEnabled,omitempty"`
	Config                  map[string]any `json:"config,omitempty"`
	DataSourceID            string         `json:"dataSourceId"`
}

type SecretScanningDataSourceDeleteEventMetadata struct {
	Type         string `json:"type"`
	DataSourceID string `json:"dataSourceId"`
}

type SecretScanningDataSourceTriggerScanEventMetadata struct {
	Type         string  `json:"type"`
	DataSourceID string  `json:"dataSourceId"`
	ResourceID   *string `json:"resourceId,omitempty"`
}

type SecretScanningDataSourceScanEventMetadata struct {
	ScanID                  string `json:"scanId"`
	ResourceID              string `json:"resourceId"`
	ResourceName            string `json:"resourceName"`
	DataSourceID            string `json:"dataSourceId"`
	DataSourceName          string `json:"dataSourceName"`
	DataSourceType          string `json:"dataSourceType"`
	ScanStatus              string `json:"scanStatus"`
	ScanType                string `json:"scanType"`
	NumberOfSecretsDetected *int   `json:"numberOfSecretsDetected,omitempty"`
}

type SecretScanningResourceListEventMetadata struct {
	Type         string   `json:"type"`
	DataSourceID string   `json:"dataSourceId"`
	ResourceIDs  []string `json:"resourceIds"`
	Count        int      `json:"count"`
}

type SecretScanningResourceAddEventMetadata struct {
	Type           string                                                `json:"type"`
	DataSourceID   string                                                `json:"dataSourceId"`
	DataSourceName string                                                `json:"dataSourceName"`
	Resources      []SecretScanningResourceAddEventMetadataResourcesItem `json:"resources"`
}

type SecretScanningResourceAddEventMetadataResourcesItem struct {
	ResourceID   string `json:"resourceId"`
	ResourceName string `json:"resourceName"`
}

type SecretScanningResourceRemoveEventMetadata struct {
	Type           string `json:"type"`
	DataSourceID   string `json:"dataSourceId"`
	DataSourceName string `json:"dataSourceName"`
	ResourceID     string `json:"resourceId"`
	ResourceName   string `json:"resourceName"`
}

type SecretScanningScanListEventMetadata struct {
	Type         string `json:"type"`
	DataSourceID string `json:"dataSourceId"`
	Count        int    `json:"count"`
}

type SecretScanningFindingListEventMetadata struct {
	FindingIDs []string `json:"findingIds"`
	Count      int      `json:"count"`
}

type SecretScanningFindingLocationListEventMetadata struct {
	FindingID    string                                                        `json:"findingId"`
	FindingRule  string                                                        `json:"findingRule"`
	ResourceID   string                                                        `json:"resourceId"`
	ResourceName string                                                        `json:"resourceName"`
	Resources    []SecretScanningFindingLocationListEventMetadataResourcesItem `json:"resources,omitempty"`
	Count        int                                                           `json:"count"`
}

type SecretScanningFindingLocationListEventMetadataResourcesItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type SecretScanningFindingUpdateEventMetadata struct {
	Status        *string                                                 `json:"status,omitempty"`
	TriageComment *string                                                 `json:"triageComment,omitempty"`
	FindingID     string                                                  `json:"findingId"`
	FindingRule   string                                                  `json:"findingRule"`
	ResourceID    string                                                  `json:"resourceId"`
	ResourceName  string                                                  `json:"resourceName"`
	Resources     []SecretScanningFindingUpdateEventMetadataResourcesItem `json:"resources,omitempty"`
}

type SecretScanningFindingUpdateEventMetadataResourcesItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type SecretScanningConfigUpdateEventMetadata struct {
	Content *string `json:"content"`
}

type GetSecretSyncsEventMetadata struct {
	Destination *string  `json:"destination,omitempty"`
	Count       int      `json:"count"`
	SyncIDs     []string `json:"syncIds"`
}

type GetSecretSyncEventMetadata struct {
	Destination string `json:"destination"`
	SyncID      string `json:"syncId"`
}

type CreateSecretSyncEventMetadata struct {
	Name                 string         `json:"name"`
	ConnectionID         string         `json:"connectionId"`
	Destination          string         `json:"destination"`
	DestinationConfig    map[string]any `json:"destinationConfig"`
	SyncOptions          map[string]any `json:"syncOptions"`
	SecretPath           string         `json:"secretPath"`
	Environment          string         `json:"environment"`
	IncludeAllSubFolders *bool          `json:"includeAllSubFolders,omitempty"`
	IsAutoSyncEnabled    *bool          `json:"isAutoSyncEnabled,omitempty"`
	SyncID               string         `json:"syncId"`
}

type UpdateSecretSyncEventMetadata struct {
	Name                 *string        `json:"name,omitempty"`
	ConnectionID         *string        `json:"connectionId,omitempty"`
	Destination          string         `json:"destination"`
	DestinationConfig    map[string]any `json:"destinationConfig,omitempty"`
	SyncOptions          map[string]any `json:"syncOptions,omitempty"`
	SecretPath           *string        `json:"secretPath,omitempty"`
	Environment          *string        `json:"environment,omitempty"`
	IncludeAllSubFolders *bool          `json:"includeAllSubFolders,omitempty"`
	IsAutoSyncEnabled    *bool          `json:"isAutoSyncEnabled,omitempty"`
	SyncID               string         `json:"syncId"`
}

type DeleteSecretSyncEventMetadata struct {
	Destination   string `json:"destination"`
	SyncID        string `json:"syncId"`
	RemoveSecrets bool   `json:"removeSecrets"`
}

type SecretSyncSyncSecretsEventMetadata struct {
	ConnectionID      string    `json:"connectionId"`
	FolderID          *string   `json:"folderId,omitempty"`
	Destination       string    `json:"destination"`
	DestinationConfig any       `json:"destinationConfig,omitempty"`
	SyncOptions       any       `json:"syncOptions,omitempty"`
	SyncStatus        *string   `json:"syncStatus,omitempty"`
	SyncID            string    `json:"syncId"`
	SyncMessage       *string   `json:"syncMessage"`
	JobID             string    `json:"jobId"`
	JobRanAt          time.Time `json:"jobRanAt"`
	CreatedSecretKeys []string  `json:"createdSecretKeys,omitempty"`
	UpdatedSecretKeys []string  `json:"updatedSecretKeys,omitempty"`
	DeletedSecretKeys []string  `json:"deletedSecretKeys,omitempty"`
}

type SecretSyncImportSecretsEventMetadata struct {
	ConnectionID        string    `json:"connectionId"`
	FolderID            *string   `json:"folderId,omitempty"`
	Destination         string    `json:"destination"`
	DestinationConfig   any       `json:"destinationConfig,omitempty"`
	SyncOptions         any       `json:"syncOptions,omitempty"`
	ImportStatus        *string   `json:"importStatus,omitempty"`
	SyncID              string    `json:"syncId"`
	ImportMessage       *string   `json:"importMessage"`
	JobID               string    `json:"jobId"`
	JobRanAt            time.Time `json:"jobRanAt"`
	ImportBehavior      string    `json:"importBehavior"`
	Environment         *string   `json:"environment"`
	EnvironmentName     *string   `json:"environmentName"`
	SecretPath          *string   `json:"secretPath"`
	ImportedSecretCount *int      `json:"importedSecretCount,omitempty"`
	CreatedSecretKeys   []string  `json:"createdSecretKeys,omitempty"`
	UpdatedSecretKeys   []string  `json:"updatedSecretKeys,omitempty"`
	SkippedSecretKeys   []string  `json:"skippedSecretKeys,omitempty"`
}

type SecretSyncRemoveSecretsEventMetadata struct {
	ConnectionID      string    `json:"connectionId"`
	FolderID          *string   `json:"folderId,omitempty"`
	Destination       string    `json:"destination"`
	DestinationConfig any       `json:"destinationConfig,omitempty"`
	SyncOptions       any       `json:"syncOptions,omitempty"`
	RemoveStatus      *string   `json:"removeStatus,omitempty"`
	SyncID            string    `json:"syncId"`
	RemoveMessage     *string   `json:"removeMessage"`
	JobID             string    `json:"jobId"`
	JobRanAt          time.Time `json:"jobRanAt"`
}

type GetSecretsEventMetadata struct {
	Environment     string `json:"environment"`
	SecretPath      string `json:"secretPath"`
	NumberOfSecrets int    `json:"numberOfSecrets"`
}

type GetSecretEventMetadata struct {
	Environment    string               `json:"environment"`
	SecretPath     string               `json:"secretPath"`
	SecretID       string               `json:"secretId"`
	SecretKey      string               `json:"secretKey"`
	SecretVersion  int                  `json:"secretVersion"`
	SecretMetadata []SecretMetadataItem `json:"secretMetadata,omitempty"`
}

type SecretMetadataItem struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type CreateSecretEventMetadata struct {
	Environment    string               `json:"environment"`
	SecretPath     string               `json:"secretPath"`
	SecretID       string               `json:"secretId"`
	SecretKey      string               `json:"secretKey"`
	SecretVersion  int                  `json:"secretVersion"`
	SecretMetadata []SecretMetadataItem `json:"secretMetadata,omitempty"`
	SecretTags     []string             `json:"secretTags,omitempty"`
}

type CreateSecretBatchEventMetadata struct {
	Environment string                                      `json:"environment"`
	SecretPath  string                                      `json:"secretPath"`
	Secrets     []CreateSecretBatchEventMetadataSecretsItem `json:"secrets"`
}

type CreateSecretBatchEventMetadataSecretsItem struct {
	SecretID       string               `json:"secretId"`
	SecretKey      string               `json:"secretKey"`
	SecretPath     *string              `json:"secretPath,omitempty"`
	SecretVersion  int                  `json:"secretVersion"`
	SecretMetadata []SecretMetadataItem `json:"secretMetadata,omitempty"`
	SecretTags     []string             `json:"secretTags,omitempty"`
}

type UpdateSecretEventMetadata struct {
	Environment    string               `json:"environment"`
	SecretPath     string               `json:"secretPath"`
	SecretID       string               `json:"secretId"`
	SecretKey      string               `json:"secretKey"`
	SecretVersion  int                  `json:"secretVersion"`
	SecretMetadata []SecretMetadataItem `json:"secretMetadata,omitempty"`
	SecretTags     []string             `json:"secretTags,omitempty"`
}

type UpdateSecretBatchEventMetadata struct {
	Environment string                                      `json:"environment"`
	SecretPath  *string                                     `json:"secretPath,omitempty"`
	Secrets     []UpdateSecretBatchEventMetadataSecretsItem `json:"secrets"`
}

type UpdateSecretBatchEventMetadataSecretsItem struct {
	SecretID       string               `json:"secretId"`
	SecretKey      string               `json:"secretKey"`
	SecretVersion  int                  `json:"secretVersion"`
	SecretMetadata []SecretMetadataItem `json:"secretMetadata,omitempty"`
	SecretPath     *string              `json:"secretPath,omitempty"`
	SecretTags     []string             `json:"secretTags,omitempty"`
}

type MoveSecretsEventMetadata struct {
	SourceEnvironment      string   `json:"sourceEnvironment"`
	SourceSecretPath       string   `json:"sourceSecretPath"`
	DestinationEnvironment string   `json:"destinationEnvironment"`
	DestinationSecretPath  string   `json:"destinationSecretPath"`
	SecretIDs              []string `json:"secretIds"`
}

type SearchSecretsByValueEventMetadata struct {
	MatchCount int `json:"matchCount"`
}

type EnableOrgWideSecretValueTrackingEventMetadata struct {
	ProjectsTotal int `json:"projectsTotal"`
}

type DuplicateSecretEventMetadata struct {
	SourceEnvironment      string                    `json:"sourceEnvironment"`
	SourceSecretPath       string                    `json:"sourceSecretPath"`
	SourceSecretID         string                    `json:"sourceSecretId"`
	SourceSecretKey        string                    `json:"sourceSecretKey"`
	DestinationEnvironment string                    `json:"destinationEnvironment"`
	DestinationSecretPath  string                    `json:"destinationSecretPath"`
	DestinationSecretID    *string                   `json:"destinationSecretId,omitempty"`
	ApprovalRequestID      *string                   `json:"approvalRequestId,omitempty"`
	ShouldOverwrite        bool                      `json:"shouldOverwrite"`
	AttributesCopied       DuplicateSecretAttributes `json:"attributesCopied"`
}

type DuplicateSecretAttributes struct {
	Value                 *bool `json:"value,omitempty"`
	Comment               *bool `json:"comment,omitempty"`
	Tags                  *bool `json:"tags,omitempty"`
	Metadata              *bool `json:"metadata,omitempty"`
	SkipMultilineEncoding *bool `json:"skipMultilineEncoding,omitempty"`
}

type DeleteSecretEventMetadata struct {
	Environment   string `json:"environment"`
	SecretPath    string `json:"secretPath"`
	SecretID      string `json:"secretId"`
	SecretKey     string `json:"secretKey"`
	SecretVersion int    `json:"secretVersion"`
}

type DeleteSecretBatchEventMetadata struct {
	Environment string                                      `json:"environment"`
	SecretPath  string                                      `json:"secretPath"`
	Secrets     []DeleteSecretBatchEventMetadataSecretsItem `json:"secrets"`
}

type DeleteSecretBatchEventMetadataSecretsItem struct {
	SecretID      string `json:"secretId"`
	SecretKey     string `json:"secretKey"`
	SecretVersion int    `json:"secretVersion"`
}

type RedactSecretVersionValueEventMetadata struct {
	Environment     string `json:"environment"`
	SecretPath      string `json:"secretPath"`
	SecretID        string `json:"secretId"`
	SecretKey       string `json:"secretKey"`
	SecretVersionID string `json:"secretVersionId"`
	SecretVersion   int    `json:"secretVersion"`
}

type GetProjectKeyEventMetadata struct {
	KeyID string `json:"keyId"`
}

type AuthorizeIntegrationEventMetadata struct {
	Integration string `json:"integration"`
}

type UpdateIntegrationAuthEventMetadata struct {
	Integration string `json:"integration"`
}

type UnauthorizeIntegrationEventMetadata struct {
	Integration string `json:"integration"`
}

type CreateIntegrationEventMetadata struct {
	IntegrationID       string  `json:"integrationId"`
	Integration         string  `json:"integration"`
	Environment         string  `json:"environment"`
	SecretPath          string  `json:"secretPath"`
	URL                 *string `json:"url,omitempty"`
	App                 *string `json:"app,omitempty"`
	AppID               *string `json:"appId,omitempty"`
	TargetEnvironment   *string `json:"targetEnvironment,omitempty"`
	TargetEnvironmentID *string `json:"targetEnvironmentId,omitempty"`
	TargetService       *string `json:"targetService,omitempty"`
	TargetServiceID     *string `json:"targetServiceId,omitempty"`
	Path                *string `json:"path,omitempty"`
	Region              *string `json:"region,omitempty"`
}

type DeleteIntegrationEventMetadata struct {
	IntegrationID                  string  `json:"integrationId"`
	Integration                    string  `json:"integration"`
	Environment                    string  `json:"environment"`
	SecretPath                     string  `json:"secretPath"`
	URL                            *string `json:"url,omitempty"`
	App                            *string `json:"app,omitempty"`
	AppID                          *string `json:"appId,omitempty"`
	TargetEnvironment              *string `json:"targetEnvironment,omitempty"`
	TargetEnvironmentID            *string `json:"targetEnvironmentId,omitempty"`
	TargetService                  *string `json:"targetService,omitempty"`
	TargetServiceID                *string `json:"targetServiceId,omitempty"`
	Path                           *string `json:"path,omitempty"`
	Region                         *string `json:"region,omitempty"`
	ShouldDeleteIntegrationSecrets *bool   `json:"shouldDeleteIntegrationSecrets,omitempty"`
}

type ManualSyncIntegrationEventMetadata struct {
	IntegrationID       string  `json:"integrationId"`
	Integration         string  `json:"integration"`
	Environment         string  `json:"environment"`
	SecretPath          string  `json:"secretPath"`
	URL                 *string `json:"url,omitempty"`
	App                 *string `json:"app,omitempty"`
	AppID               *string `json:"appId,omitempty"`
	TargetEnvironment   *string `json:"targetEnvironment,omitempty"`
	TargetEnvironmentID *string `json:"targetEnvironmentId,omitempty"`
	TargetService       *string `json:"targetService,omitempty"`
	TargetServiceID     *string `json:"targetServiceId,omitempty"`
	Path                *string `json:"path,omitempty"`
	Region              *string `json:"region,omitempty"`
}

type GetSecretImportsEventMetadata struct {
	Environment     string `json:"environment"`
	FolderID        string `json:"folderId"`
	NumberOfImports int    `json:"numberOfImports"`
}

type GetSecretImportEventMetadata struct {
	SecretImportID string `json:"secretImportId"`
	FolderID       string `json:"folderId"`
}

type CreateSecretImportEventMetadata struct {
	SecretImportID        string `json:"secretImportId"`
	FolderID              string `json:"folderId"`
	ImportFromEnvironment string `json:"importFromEnvironment"`
	ImportFromSecretPath  string `json:"importFromSecretPath"`
	ImportToEnvironment   string `json:"importToEnvironment"`
	ImportToSecretPath    string `json:"importToSecretPath"`
}

type UpdateSecretImportEventMetadata struct {
	SecretImportID      string                                           `json:"secretImportId"`
	FolderID            string                                           `json:"folderId"`
	ImportToEnvironment string                                           `json:"importToEnvironment"`
	ImportToSecretPath  string                                           `json:"importToSecretPath"`
	Position            int                                              `json:"position"`
	OrderBefore         []UpdateSecretImportEventMetadataOrderBeforeItem `json:"orderBefore,omitempty"`
	OrderAfter          []UpdateSecretImportEventMetadataOrderAfterItem  `json:"orderAfter,omitempty"`
}

type UpdateSecretImportEventMetadataOrderBeforeItem struct {
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
}

type UpdateSecretImportEventMetadataOrderAfterItem struct {
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
}

type DeleteSecretImportEventMetadata struct {
	SecretImportID        string `json:"secretImportId"`
	FolderID              string `json:"folderId"`
	ImportFromEnvironment string `json:"importFromEnvironment"`
	ImportFromSecretPath  string `json:"importFromSecretPath"`
	ImportToEnvironment   string `json:"importToEnvironment"`
	ImportToSecretPath    string `json:"importToSecretPath"`
}

type AttemptCreateSlackIntegrationEventMetadata struct {
	Slug        string  `json:"slug"`
	Description *string `json:"description,omitempty"`
}

type AttemptReinstallSlackIntegrationEventMetadata struct {
	ID   string `json:"id"`
	Slug string `json:"slug"`
}

type UpdateSlackIntegrationEventMetadata struct {
	ID                   string  `json:"id"`
	Slug                 string  `json:"slug"`
	Description          *string `json:"description,omitempty"`
	SlashCommandsEnabled *bool   `json:"slashCommandsEnabled,omitempty"`
}

type DeleteSlackIntegrationEventMetadata struct {
	ID   string `json:"id"`
	Slug string `json:"slug"`
}

type GetSlackIntegrationEventMetadata struct {
	ID   string `json:"id"`
	Slug string `json:"slug"`
}

type IntegrationSyncedEventMetadata struct {
	IntegrationID string    `json:"integrationId"`
	LastSyncJobID string    `json:"lastSyncJobId"`
	LastUsed      time.Time `json:"lastUsed"`
	SyncMessage   string    `json:"syncMessage"`
	IsSynced      bool      `json:"isSynced"`
}

type CreateSharedSecretEventMetadata struct {
	ID                string   `json:"id"`
	AccessType        string   `json:"accessType"`
	Name              *string  `json:"name,omitempty"`
	ExpiresAfterViews *int     `json:"expiresAfterViews,omitempty"`
	UsingPassword     bool     `json:"usingPassword"`
	ExpiresAt         string   `json:"expiresAt"`
	Emails            []string `json:"emails,omitempty"`
}

type CreateSecretRequestEventMetadata struct {
	ID         string  `json:"id"`
	AccessType string  `json:"accessType"`
	Name       *string `json:"name,omitempty"`
}

type DeleteSharedSecretEventMetadata struct {
	ID   string  `json:"id"`
	Name *string `json:"name,omitempty"`
}

type ReadSharedSecretEventMetadata struct {
	ID         string  `json:"id"`
	Name       *string `json:"name,omitempty"`
	AccessType string  `json:"accessType"`
}

type SecretReminderCreateEventMetadata struct {
	SecretID         string   `json:"secretId"`
	Message          *string  `json:"message,omitempty"`
	RepeatDays       *int     `json:"repeatDays,omitempty"`
	NextReminderDate *string  `json:"nextReminderDate,omitempty"`
	Recipients       []string `json:"recipients,omitempty"`
}

type SecretReminderGetEventMetadata struct {
	SecretID string `json:"secretId"`
}

type SecretReminderDeleteEventMetadata struct {
	SecretID string `json:"secretId"`
}

type DashboardListSecretsEventMetadata struct {
	Environment     string   `json:"environment"`
	SecretPath      string   `json:"secretPath"`
	NumberOfSecrets int      `json:"numberOfSecrets"`
	SecretIDs       []string `json:"secretIds"`
}

type SearchSecretsByMetadataEventMetadata struct {
	Operator        string                                            `json:"operator"`
	Filters         []SearchSecretsByMetadataEventMetadataFiltersItem `json:"filters"`
	Tags            []string                                          `json:"tags,omitempty"`
	NumberOfSecrets int                                               `json:"numberOfSecrets"`
	Secrets         []SearchSecretsByMetadataEventMetadataSecretsItem `json:"secrets"`
}

type SearchSecretsByMetadataEventMetadataFiltersItem struct {
	Key      string `json:"key"`
	Value    string `json:"value"`
	Operator string `json:"operator"`
}

type SearchSecretsByMetadataEventMetadataSecretsItem struct {
	ID          string `json:"id"`
	SecretKey   string `json:"secretKey"`
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
}

type DashboardGetSecretValueEventMetadata struct {
	SecretID    string `json:"secretId"`
	SecretKey   string `json:"secretKey"`
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
}

type DashboardGetSecretVersionValueEventMetadata struct {
	SecretID string `json:"secretId"`
	Version  string `json:"version"`
}

type GetDynamicSecretLeaseEventMetadata struct {
	DynamicSecretName     string    `json:"dynamicSecretName"`
	DynamicSecretID       string    `json:"dynamicSecretId"`
	DynamicSecretType     string    `json:"dynamicSecretType"`
	LeaseID               string    `json:"leaseId"`
	LeaseExternalEntityID string    `json:"leaseExternalEntityId"`
	LeaseExpireAt         time.Time `json:"leaseExpireAt"`
	ProjectID             string    `json:"projectId"`
	Environment           string    `json:"environment"`
	SecretPath            string    `json:"secretPath"`
}

type RenewDynamicSecretLeaseEventMetadata struct {
	DynamicSecretName     string    `json:"dynamicSecretName"`
	DynamicSecretID       string    `json:"dynamicSecretId"`
	DynamicSecretType     string    `json:"dynamicSecretType"`
	LeaseID               string    `json:"leaseId"`
	LeaseExternalEntityID string    `json:"leaseExternalEntityId"`
	NewLeaseExpireAt      time.Time `json:"newLeaseExpireAt"`
	Environment           string    `json:"environment"`
	SecretPath            string    `json:"secretPath"`
	ProjectID             string    `json:"projectId"`
}

type CreateDynamicSecretLeaseEventMetadata struct {
	DynamicSecretName     string    `json:"dynamicSecretName"`
	DynamicSecretID       string    `json:"dynamicSecretId"`
	DynamicSecretType     string    `json:"dynamicSecretType"`
	LeaseID               string    `json:"leaseId"`
	LeaseExternalEntityID string    `json:"leaseExternalEntityId"`
	LeaseExpireAt         time.Time `json:"leaseExpireAt"`
	Environment           string    `json:"environment"`
	SecretPath            string    `json:"secretPath"`
	ProjectID             string    `json:"projectId"`
}

type DeleteDynamicSecretLeaseEventMetadata struct {
	DynamicSecretName     string  `json:"dynamicSecretName"`
	DynamicSecretID       string  `json:"dynamicSecretId"`
	DynamicSecretType     string  `json:"dynamicSecretType"`
	LeaseID               string  `json:"leaseId"`
	LeaseExternalEntityID string  `json:"leaseExternalEntityId"`
	LeaseStatus           *string `json:"leaseStatus,omitempty"`
	Environment           string  `json:"environment"`
	SecretPath            string  `json:"secretPath"`
	ProjectID             string  `json:"projectId"`
	IsForced              bool    `json:"isForced"`
}

type CreateDynamicSecretEventMetadata struct {
	DynamicSecretName string  `json:"dynamicSecretName"`
	DynamicSecretType string  `json:"dynamicSecretType"`
	DynamicSecretID   string  `json:"dynamicSecretId"`
	DefaultTTL        string  `json:"defaultTTL"`
	MaxTTL            *string `json:"maxTTL,omitempty"`
	GatewayV2ID       *string `json:"gatewayV2Id,omitempty"`
	UsernameTemplate  *string `json:"usernameTemplate,omitempty"`
	Environment       string  `json:"environment"`
	SecretPath        string  `json:"secretPath"`
	ProjectID         string  `json:"projectId"`
}

type UpdateDynamicSecretEventMetadata struct {
	DynamicSecretName string   `json:"dynamicSecretName"`
	DynamicSecretID   string   `json:"dynamicSecretId"`
	DynamicSecretType string   `json:"dynamicSecretType"`
	UpdatedFields     []string `json:"updatedFields"`
	Environment       string   `json:"environment"`
	SecretPath        string   `json:"secretPath"`
	ProjectID         string   `json:"projectId"`
}

type DeleteDynamicSecretEventMetadata struct {
	DynamicSecretName string `json:"dynamicSecretName"`
	DynamicSecretID   string `json:"dynamicSecretId"`
	DynamicSecretType string `json:"dynamicSecretType"`
	Environment       string `json:"environment"`
	SecretPath        string `json:"secretPath"`
	ProjectID         string `json:"projectId"`
}

type GetDynamicSecretEventMetadata struct {
	DynamicSecretName string `json:"dynamicSecretName"`
	DynamicSecretID   string `json:"dynamicSecretId"`
	DynamicSecretType string `json:"dynamicSecretType"`
	Environment       string `json:"environment"`
	SecretPath        string `json:"secretPath"`
	ProjectID         string `json:"projectId"`
}

type ListDynamicSecretsEventMetadata struct {
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
	ProjectID   string `json:"projectId"`
}

type ListDynamicSecretLeasesEventMetadata struct {
	DynamicSecretName string `json:"dynamicSecretName"`
	DynamicSecretID   string `json:"dynamicSecretId"`
	DynamicSecretType string `json:"dynamicSecretType"`
	Environment       string `json:"environment"`
	SecretPath        string `json:"secretPath"`
	ProjectID         string `json:"projectId"`
	LeaseCount        int    `json:"leaseCount"`
}

type SecretValidationRuleCreateEventMetadata struct {
	RuleID      string  `json:"ruleId"`
	Name        string  `json:"name"`
	Type        string  `json:"type"`
	Environment *string `json:"environment,omitempty"`
	SecretPath  string  `json:"secretPath"`
	IsActive    bool    `json:"isActive"`
}

type SecretValidationRuleUpdateEventMetadata struct {
	RuleID          string  `json:"ruleId"`
	Name            *string `json:"name,omitempty"`
	Type            *string `json:"type,omitempty"`
	EnvironmentSlug *string `json:"environmentSlug,omitempty"`
	SecretPath      *string `json:"secretPath,omitempty"`
	IsActive        *bool   `json:"isActive,omitempty"`
}

type SecretValidationRuleDeleteEventMetadata struct {
	RuleID string `json:"ruleId"`
	Name   string `json:"name"`
	Type   string `json:"type"`
}

type ExternalMigrationCreateEventMetadata struct {
	ConfigID     string  `json:"configId"`
	Provider     string  `json:"provider"`
	ConnectionID *string `json:"connectionId"`
}

type ExternalMigrationUpdateEventMetadata struct {
	ConfigID     string  `json:"configId"`
	Provider     string  `json:"provider"`
	ConnectionID *string `json:"connectionId"`
}

type ExternalMigrationDeleteEventMetadata struct {
	ConfigID string `json:"configId"`
	Provider string `json:"provider"`
}

type ImportVaultSecretsEventMetadata struct {
	Environment                 string   `json:"environment"`
	SecretPath                  string   `json:"secretPath"`
	VaultNamespace              string   `json:"vaultNamespace"`
	MountPath                   string   `json:"mountPath"`
	VaultSecretPaths            []string `json:"vaultSecretPaths"`
	ConnectionID                string   `json:"connectionId"`
	KeepVaultStructure          bool     `json:"keepVaultStructure"`
	Status                      string   `json:"status"`
	ImportedSecretCount         int      `json:"importedSecretCount"`
	ApprovalRequiredSecretCount int      `json:"approvalRequiredSecretCount"`
	ImportedPaths               []string `json:"importedPaths,omitempty"`
	ApprovalRequiredPaths       []string `json:"approvalRequiredPaths,omitempty"`
}

type CreateHoneyTokenEventMetadata struct {
	HoneyTokenID string `json:"honeyTokenId"`
	Name         string `json:"name"`
	Type         string `json:"type"`
	ManagedBy    string `json:"managedBy"`
	Environment  string `json:"environment"`
	SecretPath   string `json:"secretPath"`
}

type UpdateHoneyTokenEventMetadata struct {
	HoneyTokenID string `json:"honeyTokenId"`
	Name         string `json:"name"`
	Type         string `json:"type"`
	Environment  string `json:"environment"`
	SecretPath   string `json:"secretPath"`
}

type RevokeHoneyTokenEventMetadata struct {
	HoneyTokenID string `json:"honeyTokenId"`
	Name         string `json:"name"`
	Type         string `json:"type"`
	Environment  string `json:"environment"`
	SecretPath   string `json:"secretPath"`
}

type CreateProjectFolderGrantEventMetadata struct {
	GrantID         string `json:"grantId"`
	SourceProjectID string `json:"sourceProjectId"`
	TargetProjectID string `json:"targetProjectId"`
	Environment     string `json:"environment"`
	SecretPath      string `json:"secretPath"`
}

type DeleteProjectFolderGrantEventMetadata struct {
	GrantID         string `json:"grantId"`
	SourceProjectID string `json:"sourceProjectId"`
	TargetProjectID string `json:"targetProjectId"`
	Environment     string `json:"environment"`
	SecretPath      string `json:"secretPath"`
}

type CreateSecretFolderAccessEventMetadata struct {
	FolderAccessID           string  `json:"folderAccessId"`
	FolderID                 string  `json:"folderId"`
	Environment              string  `json:"environment"`
	SecretPath               string  `json:"secretPath"`
	Permission               string  `json:"permission"`
	IsPermissionRecursive    bool    `json:"isPermissionRecursive"`
	UserID                   *string `json:"userId,omitempty"`
	IdentityID               *string `json:"identityId,omitempty"`
	IsTemporary              bool    `json:"isTemporary"`
	TemporaryMode            *string `json:"temporaryMode,omitempty"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
	TemporaryAccessEndTime   *string `json:"temporaryAccessEndTime,omitempty"`
}

type UpdateSecretFolderAccessEventMetadata struct {
	FolderAccessID           string  `json:"folderAccessId"`
	FolderID                 string  `json:"folderId"`
	Environment              string  `json:"environment"`
	SecretPath               string  `json:"secretPath"`
	Permission               string  `json:"permission"`
	IsPermissionRecursive    bool    `json:"isPermissionRecursive"`
	UserID                   *string `json:"userId,omitempty"`
	IdentityID               *string `json:"identityId,omitempty"`
	IsTemporary              bool    `json:"isTemporary"`
	TemporaryMode            *string `json:"temporaryMode,omitempty"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
	TemporaryAccessEndTime   *string `json:"temporaryAccessEndTime,omitempty"`
}

type DeleteSecretFolderAccessEventMetadata struct {
	FolderAccessID           string  `json:"folderAccessId"`
	FolderID                 string  `json:"folderId"`
	Environment              string  `json:"environment"`
	SecretPath               string  `json:"secretPath"`
	Permission               string  `json:"permission"`
	IsPermissionRecursive    bool    `json:"isPermissionRecursive"`
	UserID                   *string `json:"userId,omitempty"`
	IdentityID               *string `json:"identityId,omitempty"`
	IsTemporary              bool    `json:"isTemporary"`
	TemporaryMode            *string `json:"temporaryMode,omitempty"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
	TemporaryAccessEndTime   *string `json:"temporaryAccessEndTime,omitempty"`
}

type DeleteHoneyTokenEventMetadata struct {
	HoneyTokenID string `json:"honeyTokenId"`
	Name         string `json:"name"`
	Type         string `json:"type"`
	Environment  string `json:"environment"`
	SecretPath   string `json:"secretPath"`
}

type CreatePkiSignerEventMetadata struct {
	SignerID              string                       `json:"signerId"`
	Name                  string                       `json:"name"`
	CertificateID         *string                      `json:"certificateId,omitempty"`
	CAID                  *string                      `json:"caId,omitempty"`
	CommonName            *string                      `json:"commonName,omitempty"`
	ApprovalPolicyID      *string                      `json:"approvalPolicyId,omitempty"`
	KeySource             *string                      `json:"keySource,omitempty"`
	HsmConnectorID        *string                      `json:"hsmConnectorId,omitempty"`
	HsmKeyLabel           *string                      `json:"hsmKeyLabel,omitempty"`
	HsmKeyID              *string                      `json:"hsmKeyId,omitempty"`
	ExternalConfiguration *SignerExternalConfiguration `json:"externalConfiguration,omitempty"`
}

type SignerExternalConfiguration struct {
	CAType                     *string `json:"caType,omitempty"`
	ReissueFromExternalOrderID *string `json:"reissueFromExternalOrderId,omitempty"`
	ImportFromExternalOrderID  *string `json:"importFromExternalOrderId,omitempty"`
	Template                   *string `json:"template,omitempty"`
}

type UpdatePkiSignerEventMetadata struct {
	SignerID string `json:"signerId"`
	Name     string `json:"name"`
}

type DeletePkiSignerEventMetadata struct {
	SignerID string `json:"signerId"`
	Name     string `json:"name"`
}

type GetPkiSignerEventMetadata struct {
	SignerID string `json:"signerId"`
	Name     string `json:"name"`
}

type GetPkiSignersEventMetadata struct {
	Count  int `json:"count"`
	Offset int `json:"offset"`
	Limit  int `json:"limit"`
}

type GetPkiSignerPublicKeyEventMetadata struct {
	SignerID string `json:"signerId"`
	Name     string `json:"name"`
}

type PkiSignerSignEventMetadata struct {
	SignerID         string `json:"signerId"`
	Name             string `json:"name"`
	SigningAlgorithm string `json:"signingAlgorithm"`
}

type EnablePkiSignerEventMetadata struct {
	SignerID string `json:"signerId"`
	Name     string `json:"name"`
}

type DisablePkiSignerEventMetadata struct {
	SignerID string `json:"signerId"`
	Name     string `json:"name"`
}

type ReissuePkiSignerCertificateEventMetadata struct {
	SignerID              string                       `json:"signerId"`
	Name                  string                       `json:"name"`
	CAID                  string                       `json:"caId"`
	CommonName            *string                      `json:"commonName,omitempty"`
	KeyAlgorithm          *string                      `json:"keyAlgorithm,omitempty"`
	KeySource             *string                      `json:"keySource,omitempty"`
	HsmConnectorID        *string                      `json:"hsmConnectorId,omitempty"`
	HsmKeyAlgorithm       *string                      `json:"hsmKeyAlgorithm,omitempty"`
	ExternalConfiguration *SignerExternalConfiguration `json:"externalConfiguration,omitempty"`
}

type RenewPkiSignerCertificateEventMetadata struct {
	SignerID             string  `json:"signerId"`
	Name                 string  `json:"name"`
	Status               string  `json:"status"`
	CAID                 string  `json:"caId"`
	CAName               string  `json:"caName"`
	PreviousSerialNumber *string `json:"previousSerialNumber"`
}

type RevokePkiSignerCertificateEventMetadata struct {
	SignerID                    string `json:"signerId"`
	Name                        string `json:"name"`
	CertificateID               string `json:"certificateId"`
	CertificateCommonName       string `json:"certificateCommonName"`
	SerialNumber                string `json:"serialNumber"`
	RevocationReason            string `json:"revocationReason"`
	Status                      string `json:"status"`
	DigicertRevocationRequestID *int   `json:"digicertRevocationRequestId,omitempty"`
}

type PkiSignerCertificateRevocationDecidedEventMetadata struct {
	SignerID                    string `json:"signerId"`
	Name                        string `json:"name"`
	CertificateID               string `json:"certificateId"`
	CertificateCommonName       string `json:"certificateCommonName"`
	SerialNumber                string `json:"serialNumber"`
	RevocationReason            string `json:"revocationReason"`
	DigicertRevocationRequestID *int   `json:"digicertRevocationRequestId,omitempty"`
	Decision                    string `json:"decision"`
	Status                      string `json:"status"`
}

type ImportPkiSignerCertificateEventMetadata struct {
	SignerID                   string  `json:"signerId"`
	Name                       string  `json:"name"`
	CAID                       string  `json:"caId"`
	CAName                     string  `json:"caName"`
	ExternalOrderID            string  `json:"externalOrderId"`
	CertificateID              *string `json:"certificateId,omitempty"`
	CommonName                 *string `json:"commonName,omitempty"`
	KeyAlgorithm               *string `json:"keyAlgorithm,omitempty"`
	HsmConnectorID             string  `json:"hsmConnectorId"`
	HsmConnectorName           string  `json:"hsmConnectorName"`
	HsmKeyLabel                string  `json:"hsmKeyLabel"`
	HsmKeyID                   *string `json:"hsmKeyId,omitempty"`
	CertificateRenewBeforeDays *int    `json:"certificateRenewBeforeDays,omitempty"`
}

type ExportPkiSignerCertificateEventMetadata struct {
	SignerID     string `json:"signerId"`
	Name         string `json:"name"`
	SerialNumber string `json:"serialNumber"`
}

type UpdatePkiSignerApprovalPolicyEventMetadata struct {
	SignerID  string `json:"signerId"`
	Name      string `json:"name"`
	StepCount int    `json:"stepCount"`
}

type PkiSignerRequestToSignEventMetadata struct {
	SignerID          string  `json:"signerId"`
	Name              string  `json:"name"`
	ApprovalRequestID *string `json:"approvalRequestId,omitempty"`
}

type PkiSignerPreApproveSigningEventMetadata struct {
	SignerID          string  `json:"signerId"`
	Name              string  `json:"name"`
	ApprovalRequestID *string `json:"approvalRequestId,omitempty"`
	GranteeUserID     *string `json:"granteeUserId,omitempty"`
	GranteeIdentityID *string `json:"granteeIdentityId,omitempty"`
}

type PkiSignerRevokeRequestEventMetadata struct {
	SignerID          string `json:"signerId"`
	Name              string `json:"name"`
	ApprovalRequestID string `json:"approvalRequestId"`
}

type AddPkiSignerMemberEventMetadata struct {
	SignerID   string   `json:"signerId"`
	Kind       string   `json:"kind"`
	Role       *string  `json:"role,omitempty"`
	Added      *int     `json:"added,omitempty"`
	UserIDs    []string `json:"userIds,omitempty"`
	IdentityID *string  `json:"identityId,omitempty"`
	GroupID    *string  `json:"groupId,omitempty"`
}

type UpdatePkiSignerMemberEventMetadata struct {
	SignerID string `json:"signerId"`
	Kind     string `json:"kind"`
	MemberID string `json:"memberId"`
	Role     string `json:"role"`
}

type RemovePkiSignerMemberEventMetadata struct {
	SignerID string `json:"signerId"`
	Kind     string `json:"kind"`
	MemberID string `json:"memberId"`
}

type PkiSignerCertificateRevokedByCaEventMetadata struct {
	SignerID              string `json:"signerId"`
	Name                  string `json:"name"`
	CertificateID         string `json:"certificateId"`
	CertificateCommonName string `json:"certificateCommonName"`
	SerialNumber          string `json:"serialNumber"`
	PreviousStatus        string `json:"previousStatus"`
	Status                string `json:"status"`
}
