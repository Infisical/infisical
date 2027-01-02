package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// Account is an ACME account: a public key registered under a certificate profile, optionally through
// a PKI application (ApplicationProfileID is the pki_application_profiles row).
type Account struct {
	rec AccountRecord
}

type AccountRecord struct {
	ID                   uuid.UUID
	ProfileID            uuid.UUID
	ApplicationProfileID *uuid.UUID
	Emails               []string
	PublicKey            json.RawMessage
	PublicKeyThumbprint  string
	Alg                  string
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

type NewAccountInput struct {
	ProfileID            uuid.UUID
	ApplicationProfileID *uuid.UUID
	Emails               []string
	PublicKey            json.RawMessage
	PublicKeyThumbprint  string
	Alg                  string
}

func NewAccount(in NewAccountInput) *Account {
	emails := in.Emails
	if emails == nil {
		emails = []string{}
	}
	return &Account{rec: AccountRecord{
		ID: uuid.New(), ProfileID: in.ProfileID, ApplicationProfileID: in.ApplicationProfileID,
		Emails: emails, PublicKey: in.PublicKey, PublicKeyThumbprint: in.PublicKeyThumbprint, Alg: in.Alg,
	}}
}

func RestoreAccount(rec AccountRecord) *Account { return &Account{rec: rec} }

func (a *Account) Record() AccountRecord            { return a.rec }
func (a *Account) ID() uuid.UUID                    { return a.rec.ID }
func (a *Account) ProfileID() uuid.UUID             { return a.rec.ProfileID }
func (a *Account) ApplicationProfileID() *uuid.UUID { return a.rec.ApplicationProfileID }
func (a *Account) Emails() []string                 { return a.rec.Emails }
func (a *Account) PublicKey() json.RawMessage       { return a.rec.PublicKey }
func (a *Account) Thumbprint() string               { return a.rec.PublicKeyThumbprint }

// CheckAlg refuses a request signed with another algorithm than the one the account registered.
func (a *Account) CheckAlg(alg string) error {
	if a.rec.Alg != alg {
		return Malformed("ACME account algorithm mismatch")
	}
	return nil
}
