package models

import (
	"math"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const day = 24 * time.Hour

var enrollmentTypeNames = map[string]string{
	"api": "API", "est": "EST", "acme": "ACME", "scep": "SCEP", "microsoft-autoenrollment": "Microsoft Autoenrollment",
}

func notEligible(format string, args ...any) error {
	return errutil.BadRequest("Certificate is not eligible for auto-renewal: "+format, args...)
}

// AssertIssuedFromProfile refuses auto-renewal settings on a certificate no profile issued.
func (c *Certificate) AssertIssuedFromProfile() error {
	if c.rec.ProfileID == nil {
		return notEligible("certificate was not issued from a profile")
	}
	return nil
}

// AssertEnrollmentRenewable refuses auto-renewal for a certificate its enrollment client renews itself.
func AssertEnrollmentRenewable(enrollmentType *string) error {
	if enrollmentType == nil || *enrollmentType == "" || *enrollmentType == "api" {
		return nil
	}
	name, ok := enrollmentTypeNames[*enrollmentType]
	if !ok {
		name = *enrollmentType
	}
	return errutil.Forbidden("Certificate is not eligible for auto-renewal: %s certificates cannot be auto-renewed", name)
}

// AssertRenewableKeyMaterial refuses auto-renewal when Infisical holds neither the private key nor a CSR to renew from.
func AssertRenewableKeyMaterial(hasPrivateKey, canRenewFromCsr bool) error {
	if hasPrivateKey || canRenewFromCsr {
		return nil
	}
	return errutil.Forbidden("Certificate is not eligible for auto-renewal: Infisical holds neither its private key nor a signing request its certificate authority can renew it from. Renew it with a new key pair, or once with a CSR generated from its existing key, then turn on auto-renewal.")
}

// AssertRenewBeforeDays checks that a certificate may renew the given number of days before it expires.
func (c *Certificate) AssertRenewBeforeDays(days int, now time.Time) error {
	if c.rec.Status != StatusActive {
		return notEligible("certificate status is %s, must be %s", c.rec.Status, StatusActive)
	}
	if !c.rec.NotAfter.After(now) {
		return notEligible("certificate has expired")
	}
	if c.rec.RevokedAt != nil {
		return notEligible("certificate has been revoked")
	}
	if c.rec.RenewedByCertificateID != nil {
		return notEligible("certificate has already been renewed")
	}
	ttlDays := int(math.Ceil(float64(c.rec.NotAfter.Sub(c.rec.NotBefore)) / float64(day)))
	if days >= ttlDays {
		return errutil.BadRequest("Invalid renewal configuration: renewal threshold exceeds certificate validity period")
	}
	if !renewsFromTomorrow(days, c.rec.NotAfter, now) {
		return errutil.BadRequest("Invalid renewal configuration: renewal would be triggered immediately or in the past")
	}
	return nil
}

// renewsFromTomorrow reports whether the renewal date falls on or after the start of tomorrow, in the
// server's time zone as the TS backend computes it.
func renewsFromTomorrow(days int, notAfter, now time.Time) bool {
	renewal := notAfter.Add(-time.Duration(days) * day)
	local := now.Local()
	tomorrow := time.Date(local.Year(), local.Month(), local.Day()+1, 0, 0, 0, 0, time.Local)
	return !renewal.Before(tomorrow)
}
