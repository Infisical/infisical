// Package models holds the external migration providers and which organizations have a custom Vault import.
package models

// Provider is the source platform of an external migration.
type Provider string

const (
	ProviderVault   Provider = "vault"
	ProviderEnvKey  Provider = "env-key"
	ProviderDoppler Provider = "doppler"
)

// customVaultMigrationOrgIDs are the organizations whose Vault import uses a bespoke transform
// (vaultMigrationTransformMappings in the TS backend).
var customVaultMigrationOrgIDs = map[string]bool{
	"68c57ab3-cea5-41fc-ae38-e156b10c14d2": true,
}

// HasCustomVaultMigration reports whether the organization's Vault import uses a custom transform.
func HasCustomVaultMigration(orgID string) bool { return customVaultMigrationOrgIDs[orgID] }

// DopplerProject, DopplerEnvironment and DopplerConfig are what Doppler's API lists, shown to the
// user picking what to import.
type DopplerProject struct {
	ID          string
	Slug        string
	Name        string
	Description *string
}

type DopplerEnvironment struct {
	ID       string
	Slug     string
	Name     string
	Project  string
	ParentID *string
}

type DopplerConfig struct {
	Name        string
	Root        bool
	Locked      bool
	Environment string
	Project     string
}
