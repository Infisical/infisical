package models

import (
	"time"

	"github.com/google/uuid"
)

type SCEPChallengeType string

const (
	SCEPChallengeStatic          SCEPChallengeType = "static"
	SCEPChallengeDynamic         SCEPChallengeType = "dynamic"
	SCEPChallengeMicrosoftIntune SCEPChallengeType = "microsoft-intune"
)

// Details is a profile with its owning org and the CA, policy and enrollment configuration it references.
type Details struct {
	Profile *Profile
	OrgID   uuid.UUID
	CA      *CA
	Policy  *PolicySummary
	EST     *ESTConfig
	API     *APIConfig
	ACME    *ACMEConfig
	SCEP    *SCEPConfig
}

type CA struct {
	ID            uuid.UUID
	ProjectID     string
	Status        string
	Name          string
	IsExternal    bool
	ExternalType  *string
	ProductNameID *string
	KeyAlgorithm  *string
}

type PolicySummary struct {
	ID          uuid.UUID
	ProjectID   string
	Name        string
	Description *string
}

type ESTConfig struct {
	ID                           uuid.UUID
	DisableBootstrapCAValidation bool
	EncryptedCAChain             []byte
}

type APIConfig struct {
	ID              uuid.UUID
	AutoRenew       bool
	RenewBeforeDays *int
}

type ACMEConfig struct {
	ID                           uuid.UUID
	SkipDNSOwnershipVerification bool
	SkipEABBinding               bool
}

type SCEPConfig struct {
	ID                            uuid.UUID
	RACertificatePEM              string
	RACertExpiresAt               time.Time
	IncludeCACertInResponse       bool
	AllowCertBasedRenewal         bool
	ChallengeType                 SCEPChallengeType
	DynamicChallengeExpiryMinutes *int
	DynamicChallengeMaxPending    *int
}

// IsDynamic reports whether SCEP clients fetch a one-time challenge instead of using a static password.
func (c *SCEPConfig) IsDynamic() bool { return c.ChallengeType == SCEPChallengeDynamic }
