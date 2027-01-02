// Package models describes a certificate request: what a caller asked a CA to issue and how far it got.
package models

import (
	"encoding/asn1"
	"encoding/base64"
	"strings"
	"time"

	"github.com/google/uuid"
)

type Status string

const (
	StatusPendingApproval   Status = "pending_approval"
	StatusPending           Status = "pending"
	StatusPendingValidation Status = "pending_validation"
	StatusIssued            Status = "issued"
	StatusFailed            Status = "failed"
	StatusRejected          Status = "rejected"
)

func ParseStatus(s string) (Status, bool) {
	switch st := Status(s); st {
	case StatusPendingApproval, StatusPending, StatusPendingValidation, StatusIssued, StatusFailed, StatusRejected:
		return st, true
	}
	return "", false
}

// Matching is the stored statuses a status filter selects: "pending" covers every request still waiting.
func (s Status) Matching() []Status {
	if s == StatusPending {
		return []Status{StatusPending, StatusPendingApproval, StatusPendingValidation}
	}
	return []Status{s}
}

// Cancellable is true while no CA has finished with the request.
func (s Status) Cancellable() bool {
	return s == StatusPending || s == StatusPendingValidation
}

type AltName struct {
	Type  string `json:"type"`
	Value string `json:"value"`
}

type BasicConstraints struct {
	IsCA       bool `json:"isCA"`
	PathLength *int `json:"pathLength,omitempty"`
}

// CustomExtension is an extension the request asked for, its value base64 DER.
type CustomExtension struct {
	OID      string `json:"oid"`
	Critical bool   `json:"critical"`
	Value    string `json:"value"`
}

// presetExtensionOIDs have structured values whose readable form is not decoded here.
var presetExtensionOIDs = map[string]bool{
	"1.3.6.1.5.5.7.1.24":    true,
	"1.3.6.1.4.1.311.25.2":  true,
	"1.3.6.1.4.1.311.20.2":  true,
	"1.3.6.1.4.1.311.21.7":  true,
	"1.3.6.1.4.1.311.21.10": true,
}

// DisplayValue is the text of a free-form extension, stored as one UTF8String.
func (e CustomExtension) DisplayValue() *string {
	if presetExtensionOIDs[e.OID] {
		return nil
	}
	der, err := base64.StdEncoding.DecodeString(e.Value)
	if err != nil {
		return nil
	}
	var raw asn1.RawValue
	rest, err := asn1.Unmarshal(der, &raw)
	if err != nil || len(rest) > 0 || raw.Class != asn1.ClassUniversal || raw.Tag != asn1.TagUTF8String {
		return nil
	}
	text := string(raw.Bytes)
	return &text
}

// LinkedCertificate is the certificate a request produced.
type LinkedCertificate struct {
	ID           uuid.UUID
	SerialNumber string
	Status       string
	DeletedAt    *time.Time
}

// Request is a stored certificate request with its profile slug and linked certificate.
type Request struct {
	ID                 uuid.UUID
	CreatedAt          time.Time
	UpdatedAt          time.Time
	Status             Status
	ProjectID          string
	ProfileID          *uuid.UUID
	ProfileName        *string
	CaID               *uuid.UUID
	CertificateID      *uuid.UUID
	ApprovalRequestID  *uuid.UUID
	ApplicationID      *uuid.UUID
	CommonName         *string
	AltNames           []AltName
	Organization       *string
	OrganizationalUnit *string
	Country            *string
	State              *string
	Locality           *string
	DomainComponents   *string
	BasicConstraints   *BasicConstraints
	CustomExtensions   []CustomExtension
	ErrorMessage       *string
	PendingMessage     *string
	Metadata           *string
	Certificate        *LinkedCertificate
}

// AltNameValues is nil when the request names no SANs, so a permission condition on altNames does not see an empty list.
func (r *Request) AltNameValues() []string {
	if r.AltNames == nil {
		return nil
	}
	values := make([]string, len(r.AltNames))
	for i, san := range r.AltNames {
		values[i] = san.Value
	}
	return values
}

// IssuedCertificate is the linked certificate while it still exists.
func (r *Request) IssuedCertificate() *LinkedCertificate {
	if r.Certificate == nil || r.Certificate.DeletedAt != nil {
		return nil
	}
	return r.Certificate
}

func (r *Request) DomainComponentList() []string {
	if r.DomainComponents == nil || *r.DomainComponents == "" {
		return nil
	}
	return strings.Split(*r.DomainComponents, ",")
}

// CreatedAtWindow bounds the partition lookup of a UUID v7 id, whose first 48 bits are its creation time in ms.
func CreatedAtWindow(id uuid.UUID) (from, to time.Time, ok bool) {
	if id.Version() != 7 {
		return time.Time{}, time.Time{}, false
	}
	ms := int64(id[0])<<40 | int64(id[1])<<32 | int64(id[2])<<24 | int64(id[3])<<16 | int64(id[4])<<8 | int64(id[5])
	from = time.UnixMilli(ms).UTC()
	return from, from.Add(time.Millisecond), true
}

func CancelledMessage(actorLabel string) string {
	return "Cancelled by " + actorLabel
}

type MetadataEntry struct {
	Key   string
	Value string
}
