package models

import (
	"time"

	"github.com/google/uuid"
)

// TestResult is the outcome of a login round trip against the HSM through every gateway the connector can use.
type TestResult struct {
	OK      bool
	Members []TestMember
}

// TestMember is one gateway's outcome: SlotInfo when OK, the error fields otherwise.
type TestMember struct {
	GatewayID    uuid.UUID
	OK           bool
	SlotInfo     SlotInfo
	ErrorCode    string
	ErrorMessage string
}

type SlotInfo struct {
	Manufacturer string
	Model        string
	Firmware     string
}

// FirstFailure returns the first gateway that failed, or nil.
func (r *TestResult) FirstFailure() *TestMember {
	for i := range r.Members {
		if !r.Members[i].OK {
			return &r.Members[i]
		}
	}
	return nil
}

// Key is a private key found in the connector's slot.
type Key struct {
	KeyID        string
	KeyAlgorithm string
}

// LinkedResources lists what still uses a connector.
type LinkedResources struct {
	Certificates           []LinkedCertificate
	CertificateAuthorities []LinkedCertificateAuthority
	// TotalCount counts the certificates only, before paging.
	TotalCount int
}

type LinkedCertificate struct {
	ID          uuid.UUID
	CommonName  string
	Status      string
	NotAfter    time.Time
	HsmKeyLabel *string
	CreatedAt   time.Time
}

type LinkedCertificateAuthority struct {
	ID          uuid.UUID
	Name        string
	CommonName  *string
	Status      string
	Type        string
	HsmKeyLabel *string
	CreatedAt   time.Time
}
