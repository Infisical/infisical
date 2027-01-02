// Package models describes how much an organization holds in each product, which the dashboard
// shows on its product cards.
package models

// ProjectType is the product a project belongs to.
type ProjectType string

const (
	ProjectTypeSecretManager      ProjectType = "secret-manager"
	ProjectTypeCertificateManager ProjectType = "cert-manager"
	ProjectTypeKMS                ProjectType = "kms"
	ProjectTypeSecretScanning     ProjectType = "secret-scanning"
	ProjectTypePAM                ProjectType = "pam"
	ProjectTypeAgentVault         ProjectType = "agent-vault"
)

// Stats counts an organization's resources per product. Projects pending deletion and what they
// hold are never counted.
type Stats struct {
	// ProjectsByType has no entry for a product without projects.
	ProjectsByType map[ProjectType]int

	Secrets      int
	Environments int

	Certificates           int
	CertificateAuthorities int
	Signers                int

	KMSKeys     int
	KMIPClients int

	ScanningDataSources int
	ScanningResources   int
	ScanningFindings    int

	PAMAccounts         int
	PAMAccountTemplates int
	PAMFolders          int

	AgentVaultServices int
	AgentVaultSkills   int
}
