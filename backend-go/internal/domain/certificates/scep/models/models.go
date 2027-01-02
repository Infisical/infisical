// Package models holds what a SCEP (RFC 8894) request resolves against: a certificate profile, optionally bound
// to a PKI application, and the SCEP enrollment configuration of that profile or binding.
package models

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"time"

	"github.com/google/uuid"
)

const enrollmentTypeSCEP = "scep"

type Profile struct {
	ID             uuid.UUID
	ProjectID      string
	Slug           string
	EnrollmentType string
	ConfigID       *uuid.UUID
	// CaID is nil for a self-signed profile, which cannot serve SCEP.
	CaID *uuid.UUID
}

// ServesSCEP reports whether the profile enrolls over SCEP without an application binding.
func (p *Profile) ServesSCEP() bool { return p.EnrollmentType == enrollmentTypeSCEP }

// ApplicationBinding is a profile attached to a PKI application, with the binding's own SCEP configuration.
type ApplicationBinding struct {
	ConfigID *uuid.UUID
}

type Config struct {
	ID                      uuid.UUID
	AllowCertBasedRenewal   bool
	IncludeCACertInResponse bool
	// RACertificate is the PEM certificate of the registration authority clients encrypt requests to.
	RACertificate string
	// EncryptedRAKey is the RA private key, encrypted with the project's certificate KMS key.
	EncryptedRAKey          []byte
	HashedChallengePassword *string
	ChallengeType           ChallengeType
}

// ChallengeType is how a SCEP configuration checks the challengePassword of a PKCSReq.
type ChallengeType string

const (
	ChallengeStatic          ChallengeType = "static"
	ChallengeDynamic         ChallengeType = "dynamic"
	ChallengeMicrosoftIntune ChallengeType = "microsoft-intune"
)

// HashDynamicChallenge is how dynamic challenges are stored: hex SHA-256 of the one-time password.
func HashDynamicChallenge(challenge string) string {
	sum := sha256.Sum256([]byte(challenge))
	return hex.EncodeToString(sum[:])
}

// Transaction remembers an enrollment a client may poll for with GetCertInitial.
type Transaction struct {
	SignerCertificateDER []byte
	CertificateRequestID *uuid.UUID
	ClientCipherOID      *string
	ExpiresAt            time.Time
}

func (t *Transaction) Expired(now time.Time) bool { return now.After(t.ExpiresAt) }

// Capabilities is the GetCACaps answer, one capability per line.
func Capabilities(allowCertBasedRenewal bool) string {
	caps := []string{"POSTPKIOperation", "SHA-256", "SHA-1", "AES", "DES3", "SCEPStandard"}
	if allowCertBasedRenewal {
		caps = append(caps, "Renewal")
	}
	return strings.Join(caps, "\n")
}

// RequestStatus is the state of the certificate request behind a pending SCEP transaction.
type RequestStatus string

const (
	RequestPending           RequestStatus = "pending"
	RequestPendingApproval   RequestStatus = "pending_approval"
	RequestPendingValidation RequestStatus = "pending_validation"
	RequestIssued            RequestStatus = "issued"
)

// Pending reports whether the client should keep polling.
func (s RequestStatus) Pending() bool {
	switch s {
	case RequestPending, RequestPendingApproval, RequestPendingValidation:
		return true
	}
	return false
}
