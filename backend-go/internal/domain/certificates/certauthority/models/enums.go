// Package models holds the certificate authority entities and their rules.
package models

// Type is the kind of certificate authority, the {type} segment of /api/v1/cert-manager/ca/{type}.
type Type string

const (
	TypeInternal       Type = "internal"
	TypeACME           Type = "acme"
	TypeAzureADCS      Type = "azure-ad-cs"
	TypeADCS           Type = "adcs"
	TypeAWSPCA         Type = "aws-pca"
	TypeDigiCert       Type = "digicert"
	TypeAWSACMPublicCA Type = "aws-acm-public-ca"
	TypeVenafiTPP      Type = "venafi-tpp"
	TypeGoDaddy        Type = "godaddy"
	TypeGCPCAS         Type = "gcp-cas"
	TypeZeroSSL        Type = "zerossl"
)

// Types lists every CA type in the order TS CaType declares them, the order error messages print.
var Types = []Type{
	TypeInternal, TypeACME, TypeAzureADCS, TypeADCS, TypeAWSPCA, TypeDigiCert, TypeAWSACMPublicCA,
	TypeVenafiTPP, TypeGoDaddy, TypeGCPCAS, TypeZeroSSL,
}

func (t Type) Valid() bool {
	for _, known := range Types {
		if t == known {
			return true
		}
	}
	return false
}

type Status string

const (
	StatusActive             Status = "active"
	StatusDisabled           Status = "disabled"
	StatusPendingCertificate Status = "pending-certificate"
)

func (s Status) Valid() bool {
	switch s {
	case StatusActive, StatusDisabled, StatusPendingCertificate:
		return true
	}
	return false
}

// InternalType says whether an internal CA is self-signed or signed by a parent.
type InternalType string

const (
	InternalRoot         InternalType = "root"
	InternalIntermediate InternalType = "intermediate"
)

type KeySource string

const (
	KeySourceInfisical KeySource = "infisical"
	KeySourceHSM       KeySource = "hsm"
	KeySourceAWSKMS    KeySource = "aws-kms"
)

func (k KeySource) IsExternal() bool { return k != KeySourceInfisical && k != "" }

// CrlTrigger records why a CRL was regenerated in the REGENERATE_CA_CRL audit event.
type CrlTrigger string

const (
	CrlTriggerManual                  CrlTrigger = "manual"
	CrlTriggerRevocation              CrlTrigger = "revocation"
	CrlTriggerCaRenewal               CrlTrigger = "ca-renewal"
	CrlTriggerCaCertificateGeneration CrlTrigger = "ca-certificate-generation"
	CrlTriggerCaCertificateImport     CrlTrigger = "ca-certificate-import"
	CrlTriggerValidityChange          CrlTrigger = "validity-change"
	CrlTriggerScheduled               CrlTrigger = "scheduled"
)

const (
	DefaultCrlValidityDays = 7
	MinCrlValidityDays     = 1
	MaxCrlValidityDays     = 365
	// TextColumnMaxLength bounds every varchar(255) PKI column, the composed subject DN included.
	TextColumnMaxLength = 255
)
