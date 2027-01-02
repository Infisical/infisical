package models

import (
	"time"

	"github.com/google/uuid"
)

// CertificateSummary is what a signer listing shows of the signer's certificate.
type CertificateSummary struct {
	CommonName   *string
	SerialNumber *string
	NotAfter     *time.Time
	Status       *string
}

// ListItem is one row of a project's signer listing.
type ListItem struct {
	Signer                    *Signer
	Certificate               CertificateSummary
	ApprovalPolicyName        *string
	HasOpenCertificateRequest bool
}

// EffectiveStatus is the status the listing shows.
func (i ListItem) EffectiveStatus(now time.Time) Status {
	return EffectiveStatus(i.Signer.Status(), deref(i.Certificate.Status), i.Certificate.NotAfter, now)
}

// CertificateDetail is what the signer page shows of the signer's certificate.
type CertificateDetail struct {
	CertificateSummary
	NotBefore        *time.Time
	KeyAlgorithm     *string
	KeySource        *string
	HsmConnectorID   *string
	HsmKeyLabel      *string
	CaID             *string
	ExternalMetadata []byte
}

// Authority is a certificate authority as the signer page shows it.
type Authority struct {
	ID     uuid.UUID
	Name   string
	Status string
	Type   string
}

// Detail is a signer with its certificate, certificate authorities and approval policy, as the signer page shows it.
type Detail struct {
	Signer      *Signer
	OwnerOrgID  uuid.UUID
	Certificate CertificateDetail
	// CaType is the type of the certificate's CA, or of the signer's CA when it has no certificate yet.
	CaType *string
	// SignerCa is the CA the signer issues from, when it still exists.
	SignerCa                  *Authority
	ApprovalPolicyName        *string
	HasOpenCertificateRequest bool
}

// EffectiveStatus is the status the signer page shows.
func (d *Detail) EffectiveStatus(now time.Time) Status {
	return EffectiveStatus(d.Signer.Status(), deref(d.Certificate.Status), d.Certificate.NotAfter, now)
}

// CertificateStatus is the status of the signer's certificate, empty when it has none.
func (d *Detail) CertificateStatus() string { return deref(d.Certificate.Status) }

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
