package models

import "time"

// CurrentStatus is the status the inventory shows at a moment: a deleted certificate is deleted, a
// revoked one revoked; otherwise an expired one is expired and a replaced one renewed.
func (c *Certificate) CurrentStatus(at time.Time) Status {
	switch {
	case c.rec.DeletedAt != nil:
		return StatusDeleted
	case c.rec.Status == StatusRevoked:
		return StatusRevoked
	case !c.rec.NotAfter.After(at):
		return StatusExpired
	case c.rec.RenewedByCertificateID != nil:
		return StatusRenewed
	default:
		return StatusActive
	}
}

// ParseStatus reports whether s is one of the statuses the inventory filters on.
func ParseStatus(s string) (Status, bool) {
	switch Status(s) {
	case StatusActive, StatusExpired, StatusRevoked, StatusRenewed, StatusDeleted:
		return Status(s), true
	default:
		return "", false
	}
}

var keyAlgorithmsBySize = map[int][]string{
	2048: {"RSA_2048"},
	3072: {"RSA_3072"},
	4096: {"RSA_4096"},
	256:  {"EC_prime256v1"},
	384:  {"EC_secp384r1"},
	521:  {"EC_secp521r1"},
}

// KeyAlgorithmsForSizes lists the stored key algorithm names with one of the given key sizes.
func KeyAlgorithmsForSizes(sizes []int) []string {
	out := []string{}
	for _, size := range sizes {
		out = append(out, keyAlgorithmsBySize[size]...)
	}
	return out
}

// storedExtendedKeyUsage maps both spellings of an extended key usage to the camelCase name stored on
// certificates.
var storedExtendedKeyUsage = map[string]string{
	"client_auth": "clientAuth", "clientAuth": "clientAuth",
	"server_auth": "serverAuth", "serverAuth": "serverAuth",
	"code_signing": "codeSigning", "codeSigning": "codeSigning",
	"email_protection": "emailProtection", "emailProtection": "emailProtection",
	"ocsp_signing": "ocspSigning", "ocspSigning": "ocspSigning",
	"smart_card_logon": "smartCardLogon", "smartCardLogon": "smartCardLogon",
	"kdc_auth": "kdcAuth", "kdcAuth": "kdcAuth",
	"time_stamping": "timeStamping", "timeStamping": "timeStamping",
	"any_purpose": "anyExtendedKeyUsage", "anyExtendedKeyUsage": "anyExtendedKeyUsage",
}

// StoredExtendedKeyUsage is the name an extended key usage is stored under; an unknown name is kept.
func StoredExtendedKeyUsage(usage string) string {
	if stored, ok := storedExtendedKeyUsage[usage]; ok {
		return stored
	}
	return usage
}
