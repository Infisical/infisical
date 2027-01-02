package models

import (
	"time"

	"github.com/google/uuid"
)

// Authorization proves control of one identifier through one of its challenges.
type Authorization struct {
	rec        AuthorizationRecord
	challenges []Challenge
}

type AuthorizationRecord struct {
	ID              uuid.UUID
	AccountID       uuid.UUID
	Status          AuthStatus
	Token           string
	IdentifierType  IdentifierType
	IdentifierValue string
	Wildcard        bool
	ExpiresAt       time.Time
}

// Challenge is one way to prove control of an authorization's identifier.
type Challenge struct {
	ID          uuid.UUID
	AuthID      uuid.UUID
	Type        ChallengeType
	Status      ChallengeStatus
	ValidatedAt *time.Time
}

func RestoreAuthorization(rec AuthorizationRecord, challenges []Challenge) *Authorization {
	return &Authorization{rec: rec, challenges: challenges}
}

func (a *Authorization) Record() AuthorizationRecord { return a.rec }
func (a *Authorization) ID() uuid.UUID               { return a.rec.ID }
func (a *Authorization) Challenges() []Challenge     { return a.challenges }

// ChallengeTarget is a challenge with what validating it needs: its authorization and account.
type ChallengeTarget struct {
	Challenge         Challenge
	AuthStatus        AuthStatus
	AuthToken         string
	AuthExpiresAt     time.Time
	IdentifierType    IdentifierType
	IdentifierValue   string
	AccountID         uuid.UUID
	AccountThumbprint string
	ProfileID         uuid.UUID
	ProjectID         string
}

// KeyAuthorization is the value the client publishes to answer the challenge (RFC 8555 section 8.1).
func (t *ChallengeTarget) KeyAuthorization() string { return t.AuthToken + "." + t.AccountThumbprint }

// StartValidation is the check before a challenge moves to processing; the errors are the TS BadRequest messages.
func (t *ChallengeTarget) StartValidation(now time.Time) error {
	if t.Challenge.Status != ChallengePending {
		return &StateError{Message: "ACME challenge is " + string(t.Challenge.Status) + " instead of " + string(ChallengePending)}
	}
	if t.AuthExpiresAt.Before(now) {
		return &StateError{Message: "ACME auth has expired"}
	}
	if t.AuthStatus != AuthPending {
		return &StateError{Message: "ACME auth status is " + string(t.AuthStatus) + " instead of " + string(AuthPending)}
	}
	if t.IdentifierType == IdentifierIP && isPrivateIP(t.IdentifierValue) {
		return &StateError{Message: "Private IP addresses are not allowed"}
	}
	if !t.Challenge.Type.Validatable() {
		return &StateError{Message: "Only HTTP-01 or DNS-01 challenges are supported for now"}
	}
	return nil
}

// StateError is a refused transition the TS backend reports as a plain BadRequest, not an ACME problem.
type StateError struct{ Message string }

func (e *StateError) Error() string { return e.Message }
