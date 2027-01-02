package models

import (
	"time"

	"github.com/google/uuid"
)

// MatchedCertificate is a certificate (or internal CA) that an alert's filters select.
type MatchedCertificate struct {
	ID             uuid.UUID
	SerialNumber   string
	CommonName     string
	SAN            []string
	ProfileName    *string
	EnrollmentType CertificateOrigin
	NotBefore      time.Time
	NotAfter       time.Time
	Status         string
}

// MatchQuery selects the certificates of a project that an alert's filters match.
type MatchQuery struct {
	ProjectID     string
	Filters       []FilterRule
	ApplicationID *uuid.UUID
	// Interval is a Postgres interval: only certificates expiring within it match.
	Interval *string
	// LiveOnly keeps certificates that are not expired and not revoked.
	LiveOnly bool
	// ExcludeAlertedBy drops certificates already notified by this alert.
	ExcludeAlertedBy *uuid.UUID
	Limit            int
	Offset           int
}

// IncludesCAs reports whether internal CAs are matched: only when asked for and outside an application.
func (q MatchQuery) IncludesCAs() bool { return q.ApplicationID == nil && IncludesCAs(q.Filters) }
