package models

import (
	"crypto/x509"
	"encoding/pem"
	"fmt"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Enrollment subject actions, beyond read and edit.
const (
	EnrollmentActionRead      = "read"
	EnrollmentActionEdit      = "edit"
	EnrollmentActionRevealEab = "reveal-acme-eab-secret"
	EnrollmentActionRotateEab = "rotate-acme-eab-secret"
	EnrollmentMethodAPI       = "api"
	EnrollmentMethodEST       = "est"
	EnrollmentMethodACME      = "acme"
	applicationActionRead     = "read"
	applicationActionEdit     = "edit"
)

// ApplicationActionFor is the application action an enrollment action also needs: editing or rotating
// needs edit on the application, anything else read.
func ApplicationActionFor(enrollmentAction string) string {
	switch enrollmentAction {
	case EnrollmentActionEdit, EnrollmentActionRotateEab:
		return applicationActionEdit
	}
	return applicationActionRead
}

// APIEnrollment is how a profile issues through the API within an application.
type APIEnrollment struct {
	ID              uuid.UUID
	AutoRenew       bool
	RenewBeforeDays *int
}

// NewAPIEnrollment refuses auto-renewal without a renewal window.
func NewAPIEnrollment(autoRenew bool, renewBeforeDays *int) (APIEnrollment, error) {
	if autoRenew && renewBeforeDays == nil {
		return APIEnrollment{}, errutil.BadRequest("renewBeforeDays is required when autoRenew is true.")
	}
	return APIEnrollment{AutoRenew: autoRenew, RenewBeforeDays: renewBeforeDays}, nil
}

// ESTEnrollment is EST enrollment for a profile within an application. The passphrase is stored hashed and
// the bootstrap CA chain encrypted with the project's certificate key.
type ESTEnrollment struct {
	ID                           uuid.UUID
	DisableBootstrapCAValidation bool
	HashedPassphrase             string
	EncryptedCAChain             []byte
	// KeepCAChain leaves a stored chain in place when the update sends none.
	KeepCAChain bool
}

// ACMEEnrollment is ACME enrollment for a profile within an application.
type ACMEEnrollment struct {
	ID                           uuid.UUID
	SkipDNSOwnershipVerification bool
	SkipEabBinding               bool
	EncryptedEabSecret           []byte
}

// NewACMEEnrollment refuses skipping both DNS ownership and EAB binding.
func NewACMEEnrollment(skipDNS, skipEab bool) (ACMEEnrollment, error) {
	if skipDNS && skipEab {
		return ACMEEnrollment{}, errutil.BadRequest("skipDnsOwnershipVerification and skipEabBinding cannot both be enabled — pick at most one.")
	}
	return ACMEEnrollment{SkipDNSOwnershipVerification: skipDNS, SkipEabBinding: skipEab}, nil
}

// MinESTPassphraseLength is the shortest EST passphrase accepted.
const MinESTPassphraseLength = 8

func CheckESTPassphrase(passphrase string) error {
	if len(passphrase) < MinESTPassphraseLength {
		return errutil.BadRequest("EST passphrase must be at least 8 characters.")
	}
	return nil
}

// ESTPlanRefusal is the refusal for an organization whose plan lacks EST.
func ESTPlanRefusal() error {
	return errutil.BadRequest("Failed to enable EST enrollment due to plan restriction. Upgrade plan to use EST.")
}

func ACMENotConfigured() error {
	return errutil.NotFound("ACME enrollment is not configured for this profile.")
}

func EabSecretUnavailable() error { return errutil.NotFound("ACME EAB secret is not available.") }

// CAType is the kind of certificate authority a profile issues from; internal when the profile has none.
type CAType string

const CATypeInternal CAType = "internal"

var caTypeLabels = map[CAType]string{
	"internal": "Internal", "acme": "ACME-compatible CA", "azure-ad-cs": "Active Directory Certificate Service",
	"adcs": "Microsoft ADCS", "aws-pca": "AWS Private Certificate Authority", "digicert": "DigiCert",
	"aws-acm-public-ca": "AWS ACM Public CA", "venafi-tpp": "Venafi Trust Protection Platform", "godaddy": "GoDaddy",
	"gcp-cas": "Google Cloud CA Service", "zerossl": "ZeroSSL",
}

// requiresAPIEnrollment lists the CA types whose certificates can only be ordered through the API.
var requiresAPIEnrollment = map[CAType]bool{"aws-acm-public-ca": true, "zerossl": true}

// CheckAllowsEnrollment refuses a non-API enrollment method on a profile whose CA only supports API enrollment.
func (t CAType) CheckAllowsEnrollment(enrollmentName string) error {
	if !requiresAPIEnrollment[t] {
		return nil
	}
	return errutil.BadRequest("%s certificate authorities only support API enrollment, so %s can't be enabled for this profile. Use API enrollment instead.", t.Label(), enrollmentName)
}

// Label is the CA type's display name (CERTIFICATE_AUTHORITIES_TYPE_MAP).
func (t CAType) Label() string {
	if label, ok := caTypeLabels[t]; ok {
		return label
	}
	return string(t)
}

// CheckCAChain refuses a PEM bundle that holds no certificate or whose certificates do not form one chain
// from the first.
func CheckCAChain(chain string) error {
	if err := checkCAChain(chain); err != nil {
		return errutil.BadRequest("Failed to process certificate chain: %s", err.Error())
	}
	return nil
}

func checkCAChain(chain string) error {
	var certs []*x509.Certificate
	rest := []byte(chain)
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return fmt.Errorf("Failed to parse certificate chain")
		}
		certs = append(certs, cert)
	}
	if len(certs) == 0 {
		return fmt.Errorf("Failed to parse certificate chain")
	}
	if !chainBuilds(certs) {
		return fmt.Errorf("Invalid certificate chain")
	}
	return nil
}

// chainBuilds reports whether every certificate after the first is an issuer on the path from the first.
func chainBuilds(certs []*x509.Certificate) bool {
	used := make([]bool, len(certs))
	used[0] = true
	current, length := certs[0], 1
	for {
		next := -1
		for i, candidate := range certs {
			if !used[i] && current.CheckSignatureFrom(candidate) == nil {
				next = i
				break
			}
		}
		if next < 0 {
			return length == len(certs)
		}
		used[next] = true
		current = certs[next]
		length++
	}
}
