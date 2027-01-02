package models

// CaType says whether the issuing CA is run by Infisical or by a third party.
type CaType string

const (
	CaTypeInternal CaType = "internal"
	CaTypeExternal CaType = "external"
)

// Details is a certificate with the names and flags the inventory joins onto it.
type Details struct {
	Certificate       *Certificate
	CaName            *string
	CaType            *CaType
	ProfileName       *string
	ApplicationName   *string
	HasPrivateKey     bool
	CanRenewFromCsr   bool
	EnrollmentType    *string
	IsRenewedByClient bool
}

// Body is the encrypted certificate and chain stored for a certificate.
type Body struct {
	EncryptedCertificate      []byte
	EncryptedCertificateChain []byte
}

// MetadataEntry is one key/value pair attached to a certificate.
type MetadataEntry struct {
	Key   string
	Value string
}
