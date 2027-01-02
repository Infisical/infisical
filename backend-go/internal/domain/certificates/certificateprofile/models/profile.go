// Package models holds the certificate profile: how certificates are enrolled (API, EST, ACME, SCEP or Microsoft
// autoenrollment), which CA issues them, and which certificate policy they must meet.
package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

type EnrollmentType string

const (
	EnrollmentAPI                     EnrollmentType = "api"
	EnrollmentEST                     EnrollmentType = "est"
	EnrollmentACME                    EnrollmentType = "acme"
	EnrollmentSCEP                    EnrollmentType = "scep"
	EnrollmentMicrosoftAutoenrollment EnrollmentType = "microsoft-autoenrollment"
)

type IssuerType string

const (
	IssuerCA         IssuerType = "ca"
	IssuerSelfSigned IssuerType = "self-signed"
)

// Record is a profile as stored.
type Record struct {
	ID              uuid.UUID
	ProjectID       string
	CAID            *uuid.UUID
	PolicyID        uuid.UUID
	Slug            string
	Description     *string
	EnrollmentType  EnrollmentType
	IssuerType      IssuerType
	ESTConfigID     *uuid.UUID
	APIConfigID     *uuid.UUID
	ACMEConfigID    *uuid.UUID
	SCEPConfigID    *uuid.UUID
	ExternalConfigs *string
	Defaults        []byte
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

type Profile struct{ r Record }

// RestoreProfile trusts stored data; only stores call it.
func RestoreProfile(r Record) *Profile { return &Profile{r: r} }

func (p *Profile) ID() uuid.UUID                  { return p.r.ID }
func (p *Profile) ProjectID() string              { return p.r.ProjectID }
func (p *Profile) CAID() *uuid.UUID               { return p.r.CAID }
func (p *Profile) PolicyID() uuid.UUID            { return p.r.PolicyID }
func (p *Profile) Slug() string                   { return p.r.Slug }
func (p *Profile) Description() *string           { return p.r.Description }
func (p *Profile) EnrollmentType() EnrollmentType { return p.r.EnrollmentType }
func (p *Profile) IssuerType() IssuerType         { return p.r.IssuerType }
func (p *Profile) ESTConfigID() *uuid.UUID        { return p.r.ESTConfigID }
func (p *Profile) APIConfigID() *uuid.UUID        { return p.r.APIConfigID }
func (p *Profile) ACMEConfigID() *uuid.UUID       { return p.r.ACMEConfigID }
func (p *Profile) SCEPConfigID() *uuid.UUID       { return p.r.SCEPConfigID }
func (p *Profile) CreatedAt() time.Time           { return p.r.CreatedAt }
func (p *Profile) UpdatedAt() time.Time           { return p.r.UpdatedAt }
func (p *Profile) Record() Record                 { return p.r }

// ExternalConfigs is the stored external-CA settings document, or nil when it is absent or not valid JSON.
func (p *Profile) ExternalConfigs() json.RawMessage {
	if p.r.ExternalConfigs == nil || *p.r.ExternalConfigs == "" || !json.Valid([]byte(*p.r.ExternalConfigs)) {
		return nil
	}
	return json.RawMessage(*p.r.ExternalConfigs)
}

// Defaults is the stored certificate-request defaults document, or nil when none is set.
func (p *Profile) Defaults() json.RawMessage {
	if len(p.r.Defaults) == 0 || string(p.r.Defaults) == "null" {
		return nil
	}
	return json.RawMessage(p.r.Defaults)
}
