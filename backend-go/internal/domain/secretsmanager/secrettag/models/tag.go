// Package models holds the secret tag domain types and their invariants.
// Spec: backend/src/services/secret-tag/.
package models

import (
	"regexp"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Tag labels secrets within a project. Slug is unique per project.
type Tag struct {
	ID                 uuid.UUID
	Slug               string
	Color              *string
	ProjectID          string
	CreatedBy          *uuid.UUID
	CreatedByActorType string
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

var slugPattern = regexp.MustCompile(`^[a-zA-Z0-9]+(?:[-_:][a-zA-Z0-9]+)*$`)

// ValidateSlug enforces the slug format accepted by the API (slugSchema in the TS backend).
func ValidateSlug(slug string) error {
	if len(slug) < 1 || len(slug) > 64 || !slugPattern.MatchString(slug) {
		return errutil.Invalid("Slug must be 1-64 characters: letters, numbers, and single -, _ or : separators", "slug")
	}
	return nil
}

// Patch is a partial update; nil fields are left unchanged.
type Patch struct {
	Slug  *string
	Color *string
}
