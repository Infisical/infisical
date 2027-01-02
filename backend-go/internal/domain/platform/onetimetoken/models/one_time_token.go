// Package models describes the single-use codes sent to a user: email verification, password
// reset, invite links, MFA by email. Only a code's hash is stored, and a user has one live token
// per type and organization: issuing another replaces it.
package models

import "time"

// TokenType values are stored: rows written by the TS backend use them.
type TokenType string

const (
	TokenTypeEmailVerification     TokenType = "emailVerification"
	TokenTypeEmailChangeOTP        TokenType = "emailChangeOtp"
	TokenTypeEmailChangeCurrentOTP TokenType = "emailChangeCurrentOtp"
	TokenTypeEmailMFA              TokenType = "emailMfa"
	TokenTypeOrgInvitation         TokenType = "organizationInvitation"
	TokenTypePasswordReset         TokenType = "passwordReset"
	TokenTypePasswordSetup         TokenType = "passwordSetup"
	TokenTypeUserUnlock            TokenType = "userUnlock"
	TokenTypeWebAuthnSession       TokenType = "webauthnSession"
	TokenTypePamWsTicket           TokenType = "pamWsTicket"
)

// CodeFormat is how a code looks. A code the user types is six digits (HexBytes zero); a code that
// travels in a link is random hex of HexBytes bytes.
type CodeFormat struct {
	HexBytes int
}

func (f CodeFormat) IsSixDigit() bool { return f.HexBytes == 0 }

type Policy struct {
	Format   CodeFormat
	Lifetime time.Duration
	// TriesLeft is how many wrong guesses are allowed before the token is deleted. Nil: unlimited,
	// the code itself is unguessable.
	TriesLeft *int
}

const day = 24 * time.Hour

func tries(n int) *int { return &n }

var (
	sixDigits = CodeFormat{}
	policies  = map[TokenType]Policy{
		TokenTypeEmailVerification:     {Format: sixDigits, Lifetime: day, TriesLeft: tries(3)},
		TokenTypeEmailChangeOTP:        {Format: sixDigits, Lifetime: 10 * time.Minute, TriesLeft: tries(1)},
		TokenTypeEmailChangeCurrentOTP: {Format: sixDigits, Lifetime: 10 * time.Minute, TriesLeft: tries(1)},
		TokenTypeEmailMFA:              {Format: sixDigits, Lifetime: 5 * time.Minute, TriesLeft: tries(3)},
		TokenTypeOrgInvitation:         {Format: CodeFormat{HexBytes: 16}, Lifetime: 3 * day},
		TokenTypePasswordReset:         {Format: CodeFormat{HexBytes: 32}, Lifetime: day},
		TokenTypePasswordSetup:         {Format: CodeFormat{HexBytes: 16}, Lifetime: day},
		TokenTypeUserUnlock:            {Format: CodeFormat{HexBytes: 16}, Lifetime: 3 * day},
		TokenTypeWebAuthnSession:       {Format: CodeFormat{HexBytes: 32}, Lifetime: time.Minute, TriesLeft: tries(1)},
		TokenTypePamWsTicket:           {Format: CodeFormat{HexBytes: 32}, Lifetime: 30 * time.Second, TriesLeft: tries(1)},
	}
)

// PolicyFor reports false for a type this package does not know.
func PolicyFor(tokenType TokenType) (Policy, bool) {
	policy, ok := policies[tokenType]
	return policy, ok
}

// Key identifies a user's live token. An empty OrgID is a token that belongs to no organization.
type Key struct {
	Type   TokenType
	UserID string
	OrgID  string
}

// NewToken is a token about to be stored.
type NewToken struct {
	Key
	TokenHash string
	ExpiresAt time.Time
	TriesLeft *int
	AliasID   *string
	Payload   *string
}

type Record struct {
	ID          string
	Type        string
	PhoneNumber *string
	TokenHash   string
	TriesLeft   *int
	ExpiresAt   time.Time
	CreatedAt   time.Time
	UpdatedAt   time.Time
	UserID      *string
	OrgID       *string
	AliasID     *string
	Payload     *string
}

type FailedAttemptOutcome int

const (
	// AttemptsUnlimited tokens survive any number of wrong guesses.
	AttemptsUnlimited FailedAttemptOutcome = iota
	// AttemptsExhausted means no guesses are left: the token is deleted.
	AttemptsExhausted
	AttemptsDecremented
)

type OneTimeToken struct {
	rec Record
}

// Restore trusts stored data; only stores call it.
func Restore(rec Record) *OneTimeToken { return &OneTimeToken{rec: rec} }

func (t *OneTimeToken) Record() Record    { return t.rec }
func (t *OneTimeToken) TokenHash() string { return t.rec.TokenHash }

func (t *OneTimeToken) IsExpired(now time.Time) bool { return t.rec.ExpiresAt.Before(now) }

// FailedAttemptOutcome is what a wrong guess does to the token.
func (t *OneTimeToken) FailedAttemptOutcome() FailedAttemptOutcome {
	switch {
	case t.rec.TriesLeft == nil:
		return AttemptsUnlimited
	case *t.rec.TriesLeft <= 1:
		return AttemptsExhausted
	default:
		return AttemptsDecremented
	}
}
