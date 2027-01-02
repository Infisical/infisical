package models

import (
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// CA is a certificate authority: the certificate_authorities row plus the internal or external
// configuration row that gives it a type. A CA has exactly one of the two once it is saved.
type CA struct {
	id                   uuid.UUID
	createdAt            time.Time
	updatedAt            time.Time
	projectID            string
	status               Status
	enableDirectIssuance bool
	name                 string
	hasDeleteProtection  bool
	internal             *Internal
	external             *External
}

// Internal is an internal CA's subject, key and revocation settings.
type Internal struct {
	ID                                    uuid.UUID
	ParentCaID                            *uuid.UUID
	Type                                  InternalType
	FriendlyName                          string
	Organization                          string
	OU                                    string
	Country                               string
	Province                              string
	Locality                              string
	CommonName                            string
	DN                                    string
	SerialNumber                          *string
	MaxPathLength                         *int
	KeyAlgorithm                          string
	NotBefore                             *time.Time
	NotAfter                              *time.Time
	ActiveCaCertID                        *uuid.UUID
	CrlDistributionPointUrls              []string
	DisableManagedCrlDistributionPointUrl bool
	IsOcspEnabled                         bool
	OcspGeneration                        int64
	CrlValidityDays                       int
}

// External is an external CA's provider configuration; the ca-external unit owns its meaning.
type External struct {
	ID                 uuid.UUID
	Type               Type
	AppConnectionID    *uuid.UUID
	DNSAppConnectionID *uuid.UUID
	Configuration      []byte
	Credentials        []byte
}

type Record struct {
	ID                   uuid.UUID
	CreatedAt            time.Time
	UpdatedAt            time.Time
	ProjectID            string
	Status               Status
	EnableDirectIssuance bool
	Name                 string
	HasDeleteProtection  bool
	Internal             *Internal
	External             *External
}

// NewInternalInput is what creating an internal CA decides before it is stored.
type NewInternalInput struct {
	ProjectID           string
	Name                string
	HasDeleteProtection bool
	Internal            Internal
}

// NewInternal builds an internal CA. A root CA given a validity period is active at once; every other
// CA waits for its certificate.
func NewInternal(in NewInternalInput) (*CA, error) {
	if in.Internal.CrlValidityDays < MinCrlValidityDays || in.Internal.CrlValidityDays > MaxCrlValidityDays {
		return nil, errutil.BadRequest("CRL validity must be between %d and %d days", MinCrlValidityDays, MaxCrlValidityDays)
	}
	internal := in.Internal
	if internal.CrlDistributionPointUrls == nil {
		internal.CrlDistributionPointUrls = []string{}
	}
	status := StatusPendingCertificate
	if internal.Type == InternalRoot && internal.NotAfter != nil {
		status = StatusActive
	}
	return &CA{
		projectID: in.ProjectID, status: status, enableDirectIssuance: false, name: in.Name,
		hasDeleteProtection: in.HasDeleteProtection, internal: &internal,
	}, nil
}

func Restore(r Record) *CA {
	return &CA{
		id: r.ID, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt, projectID: r.ProjectID, status: r.Status,
		enableDirectIssuance: r.EnableDirectIssuance, name: r.Name, hasDeleteProtection: r.HasDeleteProtection,
		internal: r.Internal, external: r.External,
	}
}

func (c *CA) Record() Record {
	return Record{
		ID: c.id, CreatedAt: c.createdAt, UpdatedAt: c.updatedAt, ProjectID: c.projectID, Status: c.status,
		EnableDirectIssuance: c.enableDirectIssuance, Name: c.name, HasDeleteProtection: c.hasDeleteProtection,
		Internal: c.internal, External: c.external,
	}
}

func (c *CA) ID() uuid.UUID              { return c.id }
func (c *CA) CreatedAt() time.Time       { return c.createdAt }
func (c *CA) UpdatedAt() time.Time       { return c.updatedAt }
func (c *CA) ProjectID() string          { return c.projectID }
func (c *CA) Status() Status             { return c.status }
func (c *CA) EnableDirectIssuance() bool { return c.enableDirectIssuance }
func (c *CA) TemplateRequired() bool     { return !c.enableDirectIssuance }
func (c *CA) Name() string               { return c.name }
func (c *CA) HasDeleteProtection() bool  { return c.hasDeleteProtection }
func (c *CA) IsInternal() bool           { return c.internal != nil }
func (c *CA) External() *External        { return c.external }

// Internal returns a copy of the internal configuration, nil for an external CA.
func (c *CA) Internal() *Internal {
	if c.internal == nil {
		return nil
	}
	cp := *c.internal
	return &cp
}

// Type is the CA's provider type: internal, or the external provider's.
func (c *CA) Type() Type {
	if c.external != nil {
		return c.external.Type
	}
	return TypeInternal
}

func (c *CA) Rename(name string) { c.name = name }

func (c *CA) SetStatus(s Status) error {
	if !s.Valid() {
		return errutil.BadRequest("Invalid certificate authority status '%s'", s)
	}
	c.status = s
	return nil
}

func (c *CA) SetDeleteProtection(on bool) { c.hasDeleteProtection = on }

// AssertDeletable refuses a delete-protected CA with the TS message.
func (c *CA) AssertDeletable() error {
	if c.hasDeleteProtection {
		return errutil.BadRequest("Certificate authority \"%s\" has delete protection enabled. Turn off delete protection on the certificate authority before deleting it.", c.name)
	}
	return nil
}

// ExpiredAt is the CA certificate's expiry when it is already in the past.
func (c *CA) ExpiredAt(now time.Time) *time.Time {
	if c.internal == nil || c.internal.NotAfter == nil || c.internal.NotAfter.After(now) {
		return nil
	}
	t := *c.internal.NotAfter
	return &t
}

// RevocationSettings are the internal CA fields an update may change; nil leaves a field as it is.
type RevocationSettings struct {
	CrlDistributionPointUrls              []string
	SetCrlDistributionPointUrls           bool
	DisableManagedCrlDistributionPointUrl *bool
	IsOcspEnabled                         *bool
	CrlValidityDays                       *int
}

func (c *CA) UpdateRevocationSettings(s RevocationSettings) error {
	if c.internal == nil {
		return fmt.Errorf("models: revocation settings on an external CA")
	}
	if s.CrlValidityDays != nil && (*s.CrlValidityDays < MinCrlValidityDays || *s.CrlValidityDays > MaxCrlValidityDays) {
		return errutil.BadRequest("CRL validity must be between %d and %d days", MinCrlValidityDays, MaxCrlValidityDays)
	}
	if s.SetCrlDistributionPointUrls {
		c.internal.CrlDistributionPointUrls = append([]string{}, s.CrlDistributionPointUrls...)
	}
	if s.DisableManagedCrlDistributionPointUrl != nil {
		c.internal.DisableManagedCrlDistributionPointUrl = *s.DisableManagedCrlDistributionPointUrl
	}
	if s.IsOcspEnabled != nil {
		c.internal.IsOcspEnabled = *s.IsOcspEnabled
	}
	if s.CrlValidityDays != nil {
		c.internal.CrlValidityDays = *s.CrlValidityDays
	}
	return nil
}

// InstalledCertificate describes a CA certificate that becomes the CA's active one.
type InstalledCertificate struct {
	CertID        uuid.UUID
	SerialNumber  string
	NotBefore     time.Time
	NotAfter      time.Time
	MaxPathLength *int
	ParentCaID    *uuid.UUID
}

// InstallCertificate makes cert the active certificate and activates the CA.
func (c *CA) InstallCertificate(cert InstalledCertificate) error {
	if c.internal == nil {
		return fmt.Errorf("models: installing a certificate on an external CA")
	}
	id, serial, nb, na := cert.CertID, cert.SerialNumber, cert.NotBefore, cert.NotAfter
	c.internal.ActiveCaCertID = &id
	c.internal.SerialNumber = &serial
	c.internal.NotBefore = &nb
	c.internal.NotAfter = &na
	if cert.MaxPathLength != nil {
		c.internal.MaxPathLength = cert.MaxPathLength
	}
	if cert.ParentCaID != nil {
		c.internal.ParentCaID = cert.ParentCaID
	}
	c.status = StatusActive
	return nil
}

// RequireTemplateForIssuance turns direct issuance off (true) or on (false).
func (c *CA) RequireTemplateForIssuance(required bool) { c.enableDirectIssuance = !required }
