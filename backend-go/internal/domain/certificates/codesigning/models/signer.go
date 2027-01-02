package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Status is a signer's lifecycle state as stored. Expired is never stored: it is derived from the certificate.
type Status string

const (
	StatusPending           Status = "pending"
	StatusActive            Status = "active"
	StatusFailed            Status = "failed"
	StatusDisabled          Status = "disabled"
	StatusExpired           Status = "expired"
	StatusRevocationPending Status = "revocation_pending"
	StatusRevoked           Status = "revoked"
)

// CertificateStatusRevoked is the certificates.status of a revoked certificate.
const CertificateStatusRevoked = "revoked"

const (
	minRenewBeforeDays = 1
	maxRenewBeforeDays = 30
)

// Record is a pki_signers row.
type Record struct {
	ID                         uuid.UUID
	ProjectID                  string
	Name                       string
	Description                *string
	Status                     Status
	CertificateID              *uuid.UUID
	ApprovalPolicyID           *uuid.UUID
	LastSignedAt               *time.Time
	CreatedAt                  time.Time
	UpdatedAt                  time.Time
	CaID                       *uuid.UUID
	CommonName                 *string
	CertificateTTLDays         *int
	CertificateRenewBeforeDays *int
	CertificateFailureReason   *string
	KeyAlgorithm               string
	ExternalCaConfig           []byte
	NextAutoRenewalAt          *time.Time
	// OwnerOrgID is the organization of the signer's project.
	OwnerOrgID uuid.UUID
}

// Signer is a code signing signer: a named key and certificate in a Certificate Manager project.
type Signer struct {
	record Record
}

// Restore rebuilds a signer from stored data.
func Restore(record *Record) *Signer { return &Signer{record: *record} }

func (s *Signer) Record() Record            { return s.record }
func (s *Signer) ID() uuid.UUID             { return s.record.ID }
func (s *Signer) ProjectID() string         { return s.record.ProjectID }
func (s *Signer) Name() string              { return s.record.Name }
func (s *Signer) Status() Status            { return s.record.Status }
func (s *Signer) HasCertificate() bool      { return s.record.CertificateID != nil }
func (s *Signer) CertificateID() *uuid.UUID { return s.record.CertificateID }

// InOrg reports whether the signer belongs to the organization. Signers of other organizations are reported as
// not found.
func (s *Signer) InOrg(orgID uuid.UUID) bool { return s.record.OwnerOrgID == orgID }

// Nullable is an optional request field that can also be set to null.
type Nullable[T any] struct {
	Set   bool
	Value *T
}

// Change is a requested edit of a signer's settings.
type Change struct {
	Name            *string
	Description     Nullable[string]
	RenewBeforeDays Nullable[int]
}

// Changed reports whether the change sets any field.
func (c Change) Changed() bool { return c.Name != nil || c.Description.Set || c.RenewBeforeDays.Set }

// Edit applies a settings change. The renewal window must stay inside the certificate validity.
func (s *Signer) Edit(change Change) error {
	if days := change.RenewBeforeDays; days.Set && days.Value != nil {
		if *days.Value < minRenewBeforeDays || *days.Value > maxRenewBeforeDays {
			return errutil.BadRequest("Renew before must be between 1 and 30 days.")
		}
		if ttl := s.record.CertificateTTLDays; ttl != nil && *days.Value >= *ttl {
			return errutil.BadRequest("Renew before (%dd) must be less than the certificate validity (%dd).", *days.Value, *ttl)
		}
	}
	if change.Name != nil {
		s.record.Name = *change.Name
	}
	if change.Description.Set {
		s.record.Description = change.Description.Value
	}
	if change.RenewBeforeDays.Set {
		s.record.CertificateRenewBeforeDays = change.RenewBeforeDays.Value
	}
	return nil
}

// Enable turns a disabled signer with a certificate back on.
func (s *Signer) Enable() error {
	if s.record.Status != StatusDisabled {
		return errutil.BadRequest("Signer '%s' is not disabled (current status: %s).", s.record.Name, s.record.Status)
	}
	if s.record.CertificateID == nil {
		return errutil.BadRequest("Signer '%s' has no certificate. Reissue from a CA before enabling.", s.record.Name)
	}
	s.record.Status = StatusActive
	return nil
}

// Disable turns the signer off. It reports false when the signer already is disabled.
func (s *Signer) Disable(certificateStatus string) (bool, error) {
	if err := s.AssertNotRevoked(certificateStatus); err != nil {
		return false, err
	}
	if s.record.Status == StatusDisabled {
		return false, nil
	}
	s.record.Status = StatusDisabled
	return true, nil
}

// AssertNotRevoked refuses a signer that is being revoked or whose certificate was revoked.
func (s *Signer) AssertNotRevoked(certificateStatus string) error {
	if s.record.Status == StatusRevocationPending {
		return errutil.BadRequest("Signer '%s' is being revoked. Wait for the revoke to finish, or revoke the certificate again if it didn't finish.", s.record.Name)
	}
	if s.record.Status == StatusRevoked || certificateStatus == CertificateStatusRevoked {
		return RevokedError(s.record.Name)
	}
	return nil
}

// RevokedError is the refusal for a signer whose certificate was revoked.
func RevokedError(name string) error {
	return errutil.BadRequest("Signer '%s' can't be used because its certificate was revoked. Reissue it with a new key from the signer's options to keep signing.", name)
}

// LockHeldError is the refusal while another request holds the signer's certificate lock.
func LockHeldError(name string) error {
	return errutil.BadRequest("Signer '%s' is being changed by another request right now. Try again in a moment.", name)
}

// NotFoundError is the refusal for a signer that does not exist or is in another organization.
func NotFoundError(id string) error {
	return errutil.NotFound("Signer with ID '%s' not found", id)
}

// EffectiveStatus is the status clients see: an active signer whose certificate expired or was revoked shows that.
func EffectiveStatus(status Status, certificateStatus string, certificateNotAfter *time.Time, now time.Time) Status {
	switch status {
	case StatusRevoked, StatusRevocationPending, StatusPending, StatusFailed:
		return status
	case StatusActive, StatusDisabled, StatusExpired:
	}
	if certificateStatus == CertificateStatusRevoked {
		return StatusRevoked
	}
	if status != StatusActive {
		return status
	}
	if certificateNotAfter != nil && certificateNotAfter.Before(now) {
		return StatusExpired
	}
	return StatusActive
}
