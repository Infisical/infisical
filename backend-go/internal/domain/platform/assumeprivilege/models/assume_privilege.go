// Package models holds the assume-privilege session types. A session is a
// signed cookie, not a row: a project member who may assume another member's
// or identity's privileges acts as that target in one project for an hour.
package models

import "time"

const (
	CookieName      = "infisical-project-assume-privileges"
	SessionDuration = time.Hour
	// AuditDuration is the duration text the session-start audit event records.
	AuditDuration = "1hr"
)
