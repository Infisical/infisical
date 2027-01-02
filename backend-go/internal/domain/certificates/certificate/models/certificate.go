// Package models holds the certificate inventory entity. A certificate row is kept after deletion
// (soft delete), so most rules here are about what a deleted certificate may still do.
package models

import (
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type Status string

const (
	StatusActive  Status = "active"
	StatusExpired Status = "expired"
	StatusRevoked Status = "revoked"
	StatusRenewed Status = "renewed"
	StatusDeleted Status = "deleted"
)

// Record is the stored shape of a certificate. Stores build it; the service reads it through Certificate.
type Record struct {
	ID                        uuid.UUID
	CreatedAt                 time.Time
	UpdatedAt                 time.Time
	CaID                      *uuid.UUID
	Status                    Status
	SerialNumber              string
	FriendlyName              string
	CommonName                string
	NotBefore                 time.Time
	NotAfter                  time.Time
	RevokedAt                 *time.Time
	RevocationReason          *int
	AltNames                  *string
	CaCertID                  *uuid.UUID
	CertificateTemplateID     *uuid.UUID
	KeyUsages                 []string
	ExtendedKeyUsages         []string
	ProjectID                 string
	PkiSubscriberID           *uuid.UUID
	ProfileID                 *uuid.UUID
	RenewBeforeDays           *int
	RenewedFromCertificateID  *uuid.UUID
	RenewedByCertificateID    *uuid.UUID
	RenewalError              *string
	KeyAlgorithm              *string
	SignatureAlgorithm        *string
	SubjectOrganization       *string
	SubjectOrganizationalUnit *string
	SubjectCountry            *string
	SubjectState              *string
	SubjectLocality           *string
	SubjectDomainComponents   *string
	FingerprintSha256         *string
	FingerprintSha1           *string
	IsCA                      *bool
	PathLength                *int
	Source                    *string
	DiscoveryMetadata         []byte
	ExternalMetadata          []byte
	CustomExtensions          []byte
	ApplicationID             *uuid.UUID
	KeySource                 string
	HsmConnectorID            *uuid.UUID
	HsmKeyLabel               *string
	HsmKeyID                  *string
	HsmPublicKeySpki          []byte
	OrderID                   uuid.UUID
	DeletedAt                 *time.Time
	DeletedByActorType        *string
	DeletedByActorID          *uuid.UUID
	DeletedByActorName        *string
	DeletedVia                *string
	RevokedByActorType        *string
	RevokedByActorID          *uuid.UUID
	RevokedByActorName        *string
	RevokedVia                *string
}

type Certificate struct{ rec Record }

func Restore(rec Record) *Certificate { return &Certificate{rec: rec} }

// Record returns a copy of the stored fields, for stores and wire conversion.
func (c *Certificate) Record() Record { return c.rec }

func (c *Certificate) ID() uuid.UUID                      { return c.rec.ID }
func (c *Certificate) ProjectID() string                  { return c.rec.ProjectID }
func (c *Certificate) SerialNumber() string               { return c.rec.SerialNumber }
func (c *Certificate) CommonName() string                 { return c.rec.CommonName }
func (c *Certificate) ApplicationID() *uuid.UUID          { return c.rec.ApplicationID }
func (c *Certificate) CaCertID() *uuid.UUID               { return c.rec.CaCertID }
func (c *Certificate) RenewedByCertificateID() *uuid.UUID { return c.rec.RenewedByCertificateID }
func (c *Certificate) IsDeleted() bool                    { return c.rec.DeletedAt != nil }

// DisplayName is how messages name a certificate: its friendly name, else common name, else serial number.
func (c *Certificate) DisplayName() string {
	if c.rec.FriendlyName != "" {
		return c.rec.FriendlyName
	}
	if c.rec.CommonName != "" {
		return c.rec.CommonName
	}
	return c.rec.SerialNumber
}

// AltNameList splits the stored comma-separated alt names the way permission conditions see them.
func (c *Certificate) AltNameList() []string {
	if c.rec.AltNames == nil {
		return nil
	}
	parts := strings.Split(*c.rec.AltNames, ",")
	for i, p := range parts {
		parts[i] = strings.TrimSpace(p)
	}
	return parts
}

func (c *Certificate) deletedOn() string {
	return c.rec.DeletedAt.UTC().Format("2006-01-02T15:04:05.000Z")
}

// AssertReadable refuses a deleted certificate unless the caller asked to see deleted ones.
func (c *Certificate) AssertReadable(includeDeleted bool) error {
	if !c.IsDeleted() || includeDeleted {
		return nil
	}
	return errutil.NotFound("Certificate '%s' was deleted on %s.", c.DisplayName(), c.deletedOn())
}

// AssertMaterialAvailable refuses a deleted certificate, whose body and private key were removed.
func (c *Certificate) AssertMaterialAvailable() error {
	return c.assertNotDeleted("Its certificate and private key are no longer available.")
}

// AssertChangeable refuses a deleted certificate, which is never renewed or changed.
func (c *Certificate) AssertChangeable() error {
	return c.assertNotDeleted("It can no longer be renewed or changed.")
}

func (c *Certificate) assertNotDeleted(consequence string) error {
	if !c.IsDeleted() {
		return nil
	}
	return errutil.BadRequest("%s", fmt.Sprintf("Certificate '%s' was deleted on %s. %s", c.DisplayName(), c.deletedOn(), consequence))
}

// Subject is the subject distinguished name as the inventory stores it.
type Subject struct {
	CommonName         string
	Organization       string
	OrganizationalUnit string
	Country            string
	State              string
	Locality           string
	DomainComponents   []string
}

type Fingerprints struct {
	Sha256 string
	Sha1   string
}

type BasicConstraints struct {
	IsCA       bool
	PathLength *int
}

// HasParsedDetails reports whether the subject, fingerprints and basic constraints were stored at
// issuance. Older certificates have them only in the encrypted body.
func (c *Certificate) HasParsedDetails() bool {
	return (c.rec.FingerprintSha256 != nil && *c.rec.FingerprintSha256 != "") || c.rec.IsCA != nil
}

// StoredDetails returns the subject, fingerprints and basic constraints read from the stored columns.
func (c *Certificate) StoredDetails() (*Subject, *Fingerprints, *BasicConstraints) {
	subject := &Subject{
		CommonName:         c.rec.CommonName,
		Organization:       deref(c.rec.SubjectOrganization),
		OrganizationalUnit: deref(c.rec.SubjectOrganizationalUnit),
		Country:            deref(c.rec.SubjectCountry),
		State:              deref(c.rec.SubjectState),
		Locality:           deref(c.rec.SubjectLocality),
	}
	if dc := deref(c.rec.SubjectDomainComponents); dc != "" {
		subject.DomainComponents = strings.Split(dc, ",")
	}
	var fingerprints *Fingerprints
	if sha := deref(c.rec.FingerprintSha256); sha != "" {
		fingerprints = &Fingerprints{Sha256: sha, Sha1: deref(c.rec.FingerprintSha1)}
	}
	var constraints *BasicConstraints
	if c.rec.IsCA != nil {
		constraints = &BasicConstraints{IsCA: *c.rec.IsCA, PathLength: c.rec.PathLength}
	}
	return subject, fingerprints, constraints
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// New validates a certificate about to be stored.
func New(rec Record) (*Certificate, error) {
	if rec.ProjectID == "" {
		return nil, errutil.Invalid("A certificate must belong to a project", "projectId")
	}
	if rec.SerialNumber == "" {
		return nil, errutil.Invalid("A certificate must have a serial number", "serialNumber")
	}
	if !rec.NotAfter.After(rec.NotBefore) {
		return nil, errutil.Invalid("A certificate must expire after it becomes valid", "notAfter")
	}
	if rec.ID == uuid.Nil {
		rec.ID = uuid.New()
	}
	if rec.OrderID == uuid.Nil {
		rec.OrderID = uuid.New()
	}
	if rec.KeySource == "" {
		rec.KeySource = "infisical"
	}
	if rec.Status == "" {
		rec.Status = StatusActive
	}
	return &Certificate{rec: rec}, nil
}
