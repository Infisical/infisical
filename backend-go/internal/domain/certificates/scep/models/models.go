// Package models holds what a SCEP (RFC 8894) request resolves against: a certificate profile, optionally bound
// to a PKI application, and the SCEP enrollment configuration of that profile or binding.
package models

import (
	"strings"

	"github.com/google/uuid"
)

const enrollmentTypeSCEP = "scep"

type Profile struct {
	ID             uuid.UUID
	ProjectID      string
	EnrollmentType string
	ConfigID       *uuid.UUID
	// CaID is nil for a self-signed profile, which cannot serve SCEP.
	CaID *uuid.UUID
}

// ServesSCEP reports whether the profile enrolls over SCEP without an application binding.
func (p *Profile) ServesSCEP() bool { return p.EnrollmentType == enrollmentTypeSCEP }

// ApplicationBinding is a profile attached to a PKI application, with the binding's own SCEP configuration.
type ApplicationBinding struct {
	ConfigID *uuid.UUID
}

type Config struct {
	ID                      uuid.UUID
	AllowCertBasedRenewal   bool
	IncludeCACertInResponse bool
	// RACertificate is the PEM certificate of the registration authority clients encrypt requests to.
	RACertificate string
}

// Capabilities is the GetCACaps answer, one capability per line.
func Capabilities(allowCertBasedRenewal bool) string {
	caps := []string{"POSTPKIOperation", "SHA-256", "SHA-1", "AES", "DES3", "SCEPStandard"}
	if allowCertBasedRenewal {
		caps = append(caps, "Renewal")
	}
	return strings.Join(caps, "\n")
}
