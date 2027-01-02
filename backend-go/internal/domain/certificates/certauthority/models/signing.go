package models

import (
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/validate"
)

// NoSigningConfig is the error for an intermediate CA without a signing configuration.
func NoSigningConfig() error { return errutil.NotFound("No signing configuration found for this CA") }

// SigningConfigType is how an intermediate CA gets its certificate signed.
type SigningConfigType string

const (
	SigningInternal  SigningConfigType = "internal"
	SigningManual    SigningConfigType = "manual"
	SigningVenafi    SigningConfigType = "venafi"
	SigningAzureADCS SigningConfigType = "azure-ad-cs"
	SigningADCS      SigningConfigType = "adcs"
)

func (t SigningConfigType) Valid() bool {
	switch t {
	case SigningInternal, SigningManual, SigningVenafi, SigningAzureADCS, SigningADCS:
		return true
	}
	return false
}

// IsExternal reports whether a third-party provider, reached through an app connection, signs the CA.
func (t SigningConfigType) IsExternal() bool {
	switch t {
	case SigningVenafi, SigningAzureADCS, SigningADCS:
		return true
	case SigningInternal, SigningManual:
	}
	return false
}

// providerLabel is the provider name signing-config messages use.
func (t SigningConfigType) providerLabel() string {
	switch t {
	case SigningVenafi:
		return "Venafi"
	case SigningAzureADCS:
		return "Azure AD CS"
	case SigningADCS:
		return "ADCS"
	case SigningInternal, SigningManual:
	}
	return string(t)
}

// Destination is where an external provider issues the CA certificate. Which fields apply depends on
// the provider: Venafi uses ApplicationID, IssuingTemplateID and ValidityPeriod; Azure AD CS uses
// Template and ValidityPeriod; ADCS uses Template and CaName.
type Destination struct {
	ApplicationID     *string
	IssuingTemplateID *string
	Template          *string
	CaName            *string
	ValidityPeriod    *int64
}

// CheckFor validates the destination against the provider's schema, as the TS Zod schemas do
// (unknown fields are dropped by the caller, not refused).
func (d *Destination) CheckFor(t SigningConfigType) error {
	if d == nil {
		return errutil.Invalid("Required", "destinationConfig")
	}
	if d.ValidityPeriod != nil && *d.ValidityPeriod <= 0 && t != SigningADCS {
		return errutil.Invalid("Number must be greater than 0", "destinationConfig.validityPeriod")
	}
	switch t {
	case SigningVenafi:
		if d.ApplicationID == nil || !validate.IsUUID(*d.ApplicationID) {
			return errutil.Invalid("Invalid uuid", "destinationConfig.applicationId")
		}
		if d.IssuingTemplateID == nil || !validate.IsUUID(*d.IssuingTemplateID) {
			return errutil.Invalid("Invalid uuid", "destinationConfig.issuingTemplateId")
		}
	case SigningAzureADCS, SigningADCS:
		if d.Template == nil || *d.Template == "" {
			return errutil.Invalid("String must contain at least 1 character(s)", "destinationConfig.template")
		}
		if strings.ContainsAny(*d.Template, "\r\n") {
			return errutil.Invalid("Template name must not contain newline characters", "destinationConfig.template")
		}
		if t == SigningADCS && d.CaName != nil {
			if *d.CaName == "" {
				return errutil.Invalid("String must contain at least 1 character(s)", "destinationConfig.caName")
			}
			if strings.ContainsAny(*d.CaName, "\r\n") {
				return errutil.Invalid("CA name must not contain newline characters", "destinationConfig.caName")
			}
		}
	case SigningInternal, SigningManual:
	}
	return nil
}

// ForProvider keeps only the fields the provider's schema declares, as Zod's parse does.
func (d *Destination) ForProvider(t SigningConfigType) *Destination {
	if d == nil {
		return nil
	}
	switch t {
	case SigningVenafi:
		return &Destination{ApplicationID: d.ApplicationID, IssuingTemplateID: d.IssuingTemplateID, ValidityPeriod: d.ValidityPeriod}
	case SigningAzureADCS:
		return &Destination{Template: d.Template, ValidityPeriod: d.ValidityPeriod}
	case SigningADCS:
		return &Destination{Template: d.Template, CaName: d.CaName}
	case SigningInternal, SigningManual:
	}
	return nil
}

// SigningConfig is the ca_signing_configs row of an intermediate CA: at most one per internal CA.
type SigningConfig struct {
	id                        uuid.UUID
	internalCaID              uuid.UUID
	configType                SigningConfigType
	parentCaID                *uuid.UUID
	appConnectionID           *uuid.UUID
	destination               *Destination
	lastExternalCertificateID *string
	createdAt                 time.Time
	updatedAt                 time.Time
}

type SigningConfigRecord struct {
	ID                        uuid.UUID
	InternalCaID              uuid.UUID
	Type                      SigningConfigType
	ParentCaID                *uuid.UUID
	AppConnectionID           *uuid.UUID
	Destination               *Destination
	LastExternalCertificateID *string
	CreatedAt                 time.Time
	UpdatedAt                 time.Time
}

// NewSigningConfigInput is a signing configuration as a client asks for it.
type NewSigningConfigInput struct {
	InternalCaID    uuid.UUID
	Type            SigningConfigType
	ParentCaID      *uuid.UUID
	AppConnectionID *uuid.UUID
	Destination     *Destination
}

// NewSigningConfig checks what the type requires and keeps only the fields the type uses.
func NewSigningConfig(in NewSigningConfigInput) (*SigningConfig, error) {
	if !in.Type.Valid() {
		return nil, errutil.Invalid("Invalid discriminator value", "type")
	}
	cfg := &SigningConfig{internalCaID: in.InternalCaID, configType: in.Type}
	switch {
	case in.Type == SigningInternal:
		cfg.parentCaID = in.ParentCaID
	case in.Type.IsExternal():
		label := in.Type.providerLabel()
		if in.AppConnectionID == nil {
			return nil, errutil.BadRequest("App connection ID is required for %s signing", label)
		}
		if in.Destination == nil {
			return nil, errutil.BadRequest("Destination config is required for %s signing", label)
		}
		if err := in.Destination.CheckFor(in.Type); err != nil {
			return nil, err
		}
		cfg.appConnectionID = in.AppConnectionID
		cfg.destination = in.Destination.ForProvider(in.Type)
	}
	return cfg, nil
}

func RestoreSigningConfig(r SigningConfigRecord) *SigningConfig {
	return &SigningConfig{
		id: r.ID, internalCaID: r.InternalCaID, configType: r.Type, parentCaID: r.ParentCaID,
		appConnectionID: r.AppConnectionID, destination: r.Destination,
		lastExternalCertificateID: r.LastExternalCertificateID, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt,
	}
}

func (c *SigningConfig) Record() SigningConfigRecord {
	return SigningConfigRecord{
		ID: c.id, InternalCaID: c.internalCaID, Type: c.configType, ParentCaID: c.parentCaID,
		AppConnectionID: c.appConnectionID, Destination: c.destination,
		LastExternalCertificateID: c.lastExternalCertificateID, CreatedAt: c.createdAt, UpdatedAt: c.updatedAt,
	}
}

func (c *SigningConfig) ID() uuid.UUID               { return c.id }
func (c *SigningConfig) Type() SigningConfigType     { return c.configType }
func (c *SigningConfig) AppConnectionID() *uuid.UUID { return c.appConnectionID }

// SameType reports whether saving a config of type t would only repeat this one.
func (c *SigningConfig) SameType(t SigningConfigType) bool { return c.configType == t }

// SignedByInternalParent reports whether the internal CA parentCaID signs this CA.
func (c *SigningConfig) SignedByInternalParent(parentCaID uuid.UUID) bool {
	return c.configType == SigningInternal && c.parentCaID != nil && *c.parentCaID == parentCaID
}

// SigningChange is a partial update; nil leaves a field as it is.
type SigningChange struct {
	ParentCaID      *uuid.UUID
	AppConnectionID *uuid.UUID
	Destination     *Destination
}

// Reconfigure applies the fields this type uses and reports whether anything was applied.
// The type itself never changes.
func (c *SigningConfig) Reconfigure(ch SigningChange) (bool, error) {
	changed := false
	switch {
	case c.configType == SigningInternal:
		if ch.ParentCaID != nil {
			c.parentCaID = ch.ParentCaID
			changed = true
		}
	case c.configType.IsExternal():
		if ch.AppConnectionID != nil {
			c.appConnectionID = ch.AppConnectionID
			changed = true
		}
		if ch.Destination != nil {
			if err := ch.Destination.CheckFor(c.configType); err != nil {
				return false, err
			}
			c.destination = ch.Destination
			changed = true
		}
	}
	return changed, nil
}

// AssertInstallableThrough checks the config can install a certificate issued by provider t.
func (c *SigningConfig) AssertInstallableThrough(t SigningConfigType) error {
	label := t.providerLabel()
	if c.configType != t {
		return errutil.BadRequest("CA signing config is not configured for %s", label)
	}
	if c.appConnectionID == nil {
		return errutil.BadRequest("%s signing config is missing app connection", label)
	}
	if c.destination == nil || c.destination.CheckFor(t) != nil {
		return errutil.BadRequest("%s signing config has invalid or missing destination configuration", label)
	}
	return nil
}

func (c *SigningConfig) ParentCaID() *uuid.UUID             { return c.parentCaID }
func (c *SigningConfig) InternalCaID() uuid.UUID            { return c.internalCaID }
func (c *SigningConfig) Destination() *Destination          { return c.destination }
func (c *SigningConfig) LastExternalCertificateID() *string { return c.lastExternalCertificateID }
func (c *SigningConfig) CreatedAt() time.Time               { return c.createdAt }
func (c *SigningConfig) UpdatedAt() time.Time               { return c.updatedAt }
