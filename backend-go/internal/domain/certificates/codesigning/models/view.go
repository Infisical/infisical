package models

import (
	"encoding/json"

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

// IssuanceRequest is the signer's latest certificate request.
type IssuanceRequest struct {
	Status           string
	FailureReason    *string
	KeySource        string
	KeyAlgorithm     string
	HsmConnectorID   *uuid.UUID
	HsmKeyLabel      *string
	ExternalOrderRef []byte
}

// ExternalOrder is a CA order behind a signer's certificate.
type ExternalOrder struct {
	Provider string
	OrderID  int64
	Status   *string
}

const providerDigiCert = "digicert"

const (
	issuanceCancelling = "cancelling" //nolint:misspell // stored TS enum value
	issuanceCancelled  = "cancelled"  //nolint:misspell // stored TS enum value
)

// ClientStatus is the request status clients see: a request still being withdrawn already shows as withdrawn.
func (r *IssuanceRequest) ClientStatus() string {
	if r.Status == issuanceCancelling {
		return issuanceCancelled
	}
	return r.Status
}

// ExternalOrder is the DigiCert order the request placed, if any.
func (r *IssuanceRequest) ExternalOrder() *ExternalOrder {
	var ref struct {
		DigiCert *struct {
			OrderID    *int64  `json:"orderId"`
			LastStatus *string `json:"lastStatus"`
		} `json:"digicert"`
	}
	if len(r.ExternalOrderRef) == 0 || json.Unmarshal(r.ExternalOrderRef, &ref) != nil {
		return nil
	}
	if ref.DigiCert == nil || ref.DigiCert.OrderID == nil {
		return nil
	}
	return &ExternalOrder{Provider: providerDigiCert, OrderID: *ref.DigiCert.OrderID, Status: ref.DigiCert.LastStatus}
}

// DigiCertOrder is the DigiCert order the certificate was issued from, if any.
func (c *CertificateDetail) DigiCertOrder() *ExternalOrder {
	var meta struct {
		Type    string `json:"type"`
		OrderID *int64 `json:"orderId"`
	}
	if len(c.ExternalMetadata) == 0 || json.Unmarshal(c.ExternalMetadata, &meta) != nil {
		return nil
	}
	if meta.Type != providerDigiCert || meta.OrderID == nil || *meta.OrderID <= 0 {
		return nil
	}
	status := "issued"
	if deref(c.Status) == CertificateStatusRevoked {
		status = "revoked"
	}
	return &ExternalOrder{Provider: providerDigiCert, OrderID: *meta.OrderID, Status: &status}
}

// Revocation is a certificate revocation of the signer that has not settled yet.
type Revocation struct {
	Status        string
	CaRequestID   *int
	FailureReason *string
}
