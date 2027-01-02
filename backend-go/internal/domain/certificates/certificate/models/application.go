package models

import (
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

// IsLive reports whether the certificate counts toward live certificate quotas: active, not deleted, revoked,
// replaced or expired.
func (c *Certificate) IsLive(at time.Time) bool {
	r := c.rec
	return r.Status == StatusActive && r.DeletedAt == nil && r.RevokedAt == nil && r.RenewedByCertificateID == nil && r.NotAfter.After(at)
}

// AssertAssignableToApplication refuses a certificate already bound to an Application; the binding never moves.
func (c *Certificate) AssertAssignableToApplication() error {
	if c.rec.ApplicationID != nil {
		return errutil.BadRequest("This certificate is already assigned to an Application and cannot be moved.")
	}
	return nil
}
