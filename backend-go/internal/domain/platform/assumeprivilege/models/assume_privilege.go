// Package models holds the assume-privilege session types. A session is a
// signed cookie, not a row: a project member who may assume another member's
// or identity's privileges acts as that target in one project for an hour.
package models

import (
	"time"

	"github.com/infisical/api/internal/platform/auth"
)

const (
	CookieName      = "infisical-project-assume-privileges"
	SessionDuration = time.Hour
	// AuditDuration is the duration text the session-start audit event records.
	AuditDuration = "1hr"
)

// Session is the claim set of an assume-privilege token.
type Session struct {
	TokenVersionID string
	ProjectID      string
	RequesterID    string
	ActorType      auth.ActorType
	ActorID        string
}

// IsAssumableActorType reports whether privileges of this kind of actor can be
// assumed: only users and machine identities are project members.
func IsAssumableActorType(actorType auth.ActorType) bool {
	return actorType == auth.ActorTypeUser || actorType == auth.ActorTypeIdentity
}
