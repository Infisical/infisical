package models

// UsageKind names one kind of resource that can be bound to a gateway or a gateway pool.
type UsageKind string

const (
	UsageAppConnections      UsageKind = "appConnections"
	UsageDynamicSecrets      UsageKind = "dynamicSecrets"
	UsageKubernetesAuths     UsageKind = "kubernetesAuths"
	UsagePkiDiscoveryConfigs UsageKind = "pkiDiscoveryConfigs"
	UsagePamAccounts         UsageKind = "pamAccounts"
	UsagePamAccountTemplates UsageKind = "pamAccountTemplates"
	UsageIacProjects         UsageKind = "iacProjects"
)

type ConnectedAppConnection struct {
	ID          string
	Name        string
	App         string
	ProjectID   *string
	ProjectName *string
}

// ConnectedDynamicSecret carries Type only in the pool view.
type ConnectedDynamicSecret struct {
	ID              string
	Name            string
	Type            string
	FolderID        string
	ProjectID       string
	ProjectName     string
	EnvironmentSlug string
}

type ConnectedKubernetesAuth struct {
	ID           string
	IdentityID   string
	IdentityName *string
}

type ConnectedPkiDiscoveryConfig struct {
	ID          string
	Name        string
	ProjectID   string
	ProjectName *string
}

type ConnectedPamAccount struct {
	ID          string
	Name        string
	AccountType string
	FolderName  *string
}

type ConnectedPamAccountTemplate struct {
	ID   string
	Name string
	Type string
}

// ConnectedIacProject is an Infrastructure Management project whose runs execute on the gateway or pool.
type ConnectedIacProject struct {
	ID   string
	Name string
}

// ConnectedResources is everything bound to one gateway.
type ConnectedResources struct {
	AppConnections      []ConnectedAppConnection
	DynamicSecrets      []ConnectedDynamicSecret
	KubernetesAuths     []ConnectedKubernetesAuth
	PkiDiscoveryConfigs []ConnectedPkiDiscoveryConfig
	PamAccounts         []ConnectedPamAccount
	PamAccountTemplates []ConnectedPamAccountTemplate
	IacProjects         []ConnectedIacProject
}

// PoolConnectedResources is everything bound to one pool. PAM cannot bind to a pool.
type PoolConnectedResources struct {
	KubernetesAuths     []ConnectedKubernetesAuth
	PkiDiscoveryConfigs []ConnectedPkiDiscoveryConfig
	AppConnections      []ConnectedAppConnection
	DynamicSecrets      []ConnectedDynamicSecret
	IacProjects         []ConnectedIacProject
}
