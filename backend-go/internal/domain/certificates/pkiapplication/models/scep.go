package models

import (
	"encoding/asn1"
	"encoding/pem"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Spec: backend/src/ee/services/pki-scep (challenge types, RA certificate, CA checks) and
// pki-application-enrollment-service.ts setScepEnrollment.

const EnrollmentMethodSCEP = "scep"

type ScepChallengeType string

const (
	ScepChallengeStatic          ScepChallengeType = "static"
	ScepChallengeDynamic         ScepChallengeType = "dynamic"
	ScepChallengeMicrosoftIntune ScepChallengeType = "microsoft-intune"
)

const (
	defaultDynamicChallengeExpiryMinutes = 60
	defaultDynamicChallengeMaxPending    = 100
)

// SCEPEnrollment is a profile's SCEP configuration. The RA certificate and its encrypted key are
// generated once, when SCEP is first turned on, and kept across later updates.
type SCEPEnrollment struct {
	ID                            uuid.UUID
	ChallengeType                 ScepChallengeType
	HashedChallengePassword       *string
	IncludeCACertInResponse       bool
	AllowCertBasedRenewal         bool
	SignRAWithCA                  bool
	DynamicChallengeExpiryMinutes *int
	DynamicChallengeMaxPending    *int
	ValidationConnectionID        *uuid.UUID
	RACertificate                 string
	RACertExpiresAt               time.Time
	EncryptedRAPrivateKey         []byte
}

// SCEPSettings is what an admin asks for when turning SCEP on or changing it.
type SCEPSettings struct {
	ChallengeType                 ScepChallengeType
	ChallengePasswordSet          bool
	IncludeCACertInResponse       bool
	AllowCertBasedRenewal         *bool
	DynamicChallengeExpiryMinutes *int
	DynamicChallengeMaxPending    *int
	ValidationConnectionID        *uuid.UUID
}

// IsIntune reports whether each request is validated against Microsoft Intune.
func (s SCEPSettings) IsIntune() bool { return s.ChallengeType == ScepChallengeMicrosoftIntune }

// Check refuses settings that cannot work together, in the order the TS service checks them.
func (s SCEPSettings) Check() error {
	if s.IsIntune() && s.AllowCertBasedRenewal != nil && *s.AllowCertBasedRenewal {
		return errutil.BadRequest("Certificate-based renewal cannot be enabled with Microsoft Intune validation, because renewals would skip Intune's per-request validation.")
	}
	if s.IsIntune() && s.ValidationConnectionID == nil {
		return errutil.BadRequest("A Microsoft Intune connection is required for Microsoft Intune SCEP validation.")
	}
	if s.ChallengeType == ScepChallengeStatic && !s.ChallengePasswordSet {
		return errutil.BadRequest("challengePassword is required for static SCEP challenges.")
	}
	return nil
}

// Apply writes the settings onto the enrollment: a challenge password is only replaced when one is
// given, Intune turns certificate-based renewal off, and the dynamic challenge limits only apply to
// dynamic challenges.
func (s SCEPSettings) Apply(e *SCEPEnrollment, hashedChallengePassword *string, signRAWithCA bool) {
	e.ChallengeType = s.ChallengeType
	if hashedChallengePassword != nil {
		e.HashedChallengePassword = hashedChallengePassword
	}
	e.IncludeCACertInResponse = s.IncludeCACertInResponse
	e.AllowCertBasedRenewal = !s.IsIntune() && (s.AllowCertBasedRenewal == nil || *s.AllowCertBasedRenewal)
	e.SignRAWithCA = signRAWithCA
	e.DynamicChallengeExpiryMinutes, e.DynamicChallengeMaxPending = nil, nil
	if s.ChallengeType == ScepChallengeDynamic {
		e.DynamicChallengeExpiryMinutes = intOr(s.DynamicChallengeExpiryMinutes, defaultDynamicChallengeExpiryMinutes)
		e.DynamicChallengeMaxPending = intOr(s.DynamicChallengeMaxPending, defaultDynamicChallengeMaxPending)
	}
	e.ValidationConnectionID = nil
	if s.IsIntune() {
		e.ValidationConnectionID = s.ValidationConnectionID
	}
}

func intOr(v *int, fallback int) *int {
	if v != nil {
		return v
	}
	return &fallback
}

// CheckRASigning refuses a CA-signed RA certificate the CA type cannot issue, an Intune setup without
// one, and a change to the signing of an existing enrollment, which would regenerate the RA
// certificate devices already trust.
func CheckRASigning(caType CAType, requested *bool, isIntune bool, existing *SCEPEnrollment) (bool, error) {
	signRAWithCA := requested != nil && *requested
	if signRAWithCA && caType != CATypeInternal {
		return false, errutil.BadRequest("CA-signed SCEP RA certificates are not supported for '%s' certificate authorities.", caType)
	}
	if isIntune && !signRAWithCA {
		return false, errutil.BadRequest("Microsoft Intune validation requires the RA certificate to be signed with the CA. Enable 'Sign RA certificate with the CA' on this SCEP enrollment.")
	}
	if existing != nil && existing.SignRAWithCA != signRAWithCA {
		return false, errutil.BadRequest("Signing the RA certificate with the CA cannot be changed for an existing SCEP enrollment. Disable SCEP enrollment and set it up again to change it.")
	}
	return signRAWithCA, nil
}

// IntuneNeedsInternalCA refuses Intune validation on an external CA, which issues asynchronously while
// Intune has no pending state.
func IntuneNeedsInternalCA(caType CAType) error {
	if caType == CATypeInternal {
		return nil
	}
	return errutil.BadRequest("Microsoft Intune validation requires an internal certificate authority. This profile uses %s, which issues asynchronously and cannot complete within a SCEP request.", caType.Label())
}

// RASubject is the subject common name of the RA certificate generated for an application profile.
func RASubject(applicationID, profileID uuid.UUID) string {
	return "Infisical SCEP RA - app-" + applicationID.String() + "-" + profileID.String()
}

const RACertValidityYears = 10

func SCEPPlanRefusal() error {
	return errutil.BadRequest("Failed to enable SCEP enrollment due to plan restriction. Upgrade plan to use SCEP.")
}

// compositeKeyAlgorithms are the post-quantum composite key algorithms, which SCEP clients cannot use.
var compositeKeyAlgorithms = map[string]bool{
	"MLDSA87-ECDSA-P384-SHA512": true, "MLDSA65-ECDSA-P256-SHA512": true, "MLDSA44-ECDSA-P256-SHA256": true,
	"MLDSA65-RSA3072-PSS-SHA512": true, "MLDSA65-Ed25519-SHA512": true, "MLDSA44-Ed25519-SHA512": true,
}

// SCEPUnsupportedReason explains why SCEP cannot use a CA, or returns nil when it can. chainHasComposite
// reports whether the CA's active certificate chain holds a composite certificate.
func SCEPUnsupportedReason(keyAlgorithm string, chainHasComposite bool) *string {
	var reason string
	switch {
	case compositeKeyAlgorithms[keyAlgorithm]:
		reason = "SCEP enrollment can't use this profile's certificate authority, because it has a composite key and SCEP clients only support RSA and ECDSA. Give the profile a certificate authority with an RSA or ECDSA key, or use a different enrollment method."
	case chainHasComposite:
		reason = "SCEP enrollment can't use this profile's certificate authority, because its certificate chain has a composite certificate and SCEP clients only support RSA and ECDSA. Give the profile a certificate authority whose whole chain is RSA or ECDSA, or use a different enrollment method."
	default:
		return nil
	}
	return &reason
}

// compositeSignatureOIDs are the composite ML-DSA signature algorithms (id-alg arc 1.3.6.1.5.5.7.6).
var compositeSignatureOIDs = map[string]bool{
	"1.3.6.1.5.5.7.6.49": true, "1.3.6.1.5.5.7.6.45": true, "1.3.6.1.5.5.7.6.40": true,
	"1.3.6.1.5.5.7.6.41": true, "1.3.6.1.5.5.7.6.48": true, "1.3.6.1.5.5.7.6.39": true,
}

// ChainHasComposite reports whether any certificate in the PEM bundles has a composite key or is signed
// with a composite algorithm.
func ChainHasComposite(pemBundles ...string) bool {
	for _, bundle := range pemBundles {
		rest := []byte(bundle)
		for {
			var block *pem.Block
			block, rest = pem.Decode(rest)
			if block == nil {
				break
			}
			if block.Type == "CERTIFICATE" && isCompositeCertificate(block.Bytes) {
				return true
			}
		}
	}
	return false
}

type algorithmIdentifier struct {
	Algorithm  asn1.ObjectIdentifier
	Parameters asn1.RawValue `asn1:"optional"`
}

// isCompositeCertificate reads the algorithm identifiers from the DER itself, because crypto/x509 does
// not know the composite algorithms.
func isCompositeCertificate(der []byte) bool {
	var cert struct {
		TBS struct {
			Raw           asn1.RawContent
			Version       int `asn1:"optional,explicit,default:0,tag:0"`
			Serial        asn1.RawValue
			Signature     algorithmIdentifier
			Issuer        asn1.RawValue
			Validity      asn1.RawValue
			Subject       asn1.RawValue
			PublicKeyInfo struct {
				Algorithm algorithmIdentifier
				PublicKey asn1.BitString
			}
		} `asn1:""`
		SignatureAlgorithm algorithmIdentifier
	}
	if _, err := asn1.Unmarshal(der, &cert); err != nil {
		return false
	}
	return compositeSignatureOIDs[cert.TBS.PublicKeyInfo.Algorithm.Algorithm.String()] ||
		compositeSignatureOIDs[cert.SignatureAlgorithm.Algorithm.String()]
}
