package models

import (
	"time"

	"github.com/google/uuid"
)

// Cert is one version of a CA's certificate, KMS-encrypted with the project's certificate key.
type Cert struct {
	ID                        uuid.UUID
	CreatedAt                 time.Time
	UpdatedAt                 time.Time
	CaID                      uuid.UUID
	EncryptedCertificate      []byte
	EncryptedCertificateChain []byte
	Version                   int
	CaSecretID                uuid.UUID
}

// Secret is where a CA's signing key lives: an encrypted local key or a reference to an external one.
type Secret struct {
	ID                       uuid.UUID
	CreatedAt                time.Time
	UpdatedAt                time.Time
	CaID                     uuid.UUID
	EncryptedPrivateKey      []byte
	KeySource                KeySource
	HsmConnectorID           *uuid.UUID
	AppConnectionID          *uuid.UUID
	ExternalKeyID            *string
	PublicKeySpki            []byte
	PostQuantumExternalKeyID *string
}

// Crl is a CA's current certificate revocation list; each CA has exactly one, replaced in place.
type Crl struct {
	ID           uuid.UUID
	CreatedAt    time.Time
	UpdatedAt    time.Time
	CaID         uuid.UUID
	EncryptedCrl []byte
	CaSecretID   uuid.UUID
	ThisUpdate   *time.Time
	NextUpdate   *time.Time
	CrlNumber    int64
}

// CrossSignedCert is the one copy of a CA's certificate that another CA signed, used in issued chains.
type CrossSignedCert struct {
	ID                        uuid.UUID
	CaID                      uuid.UUID
	EncryptedCertificate      []byte
	EncryptedCertificateChain []byte
	Issuer                    string
	SerialNumber              string
	PublicKeyFingerprint      string
	NotBefore                 time.Time
	NotAfter                  time.Time
	MaxPathLength             *int
	CreatedAt                 time.Time
	UpdatedAt                 time.Time
}

// CrossSignedInHierarchy is a cross-signed certificate of a CA at Depth levels above the CA a query
// started from (0 for that CA itself).
type CrossSignedInHierarchy struct {
	Cert   CrossSignedCert
	Depth  int
	CaName string
}
