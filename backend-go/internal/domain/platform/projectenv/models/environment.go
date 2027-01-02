// Package models holds a project's environment: a named slot (dev, staging, prod) that orders a
// project's secrets. Spec: backend/src/services/project-env.
//
// A deleted environment waits out the same grace period as a deleted project. While it waits it
// keeps its slug, so the slug stays taken until the environment is restored or removed for good.
package models

import (
	"regexp"
	"time"

	"github.com/google/uuid"

	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const softDeleteGrace = projectmodels.SoftDeleteGraceDays * 24 * time.Hour

type Record struct {
	ID                  uuid.UUID
	Name                string
	Slug                string
	Position            int
	ProjectID           string
	CreatedAt           time.Time
	UpdatedAt           time.Time
	DeleteAfter         *time.Time
	SoftDeletedAt       *time.Time
	DeletedByUserID     *uuid.UUID
	DeletedByIdentityID *uuid.UUID
}

type Environment struct{ rec Record }

// Restore rebuilds an environment from stored data.
func Restore(rec Record) *Environment { return &Environment{rec: rec} }

func (e *Environment) Record() Record    { return e.rec }
func (e *Environment) ID() uuid.UUID     { return e.rec.ID }
func (e *Environment) Slug() string      { return e.rec.Slug }
func (e *Environment) Name() string      { return e.rec.Name }
func (e *Environment) Position() int     { return e.rec.Position }
func (e *Environment) ProjectID() string { return e.rec.ProjectID }

// IsDeleted reports whether the environment is waiting out its deletion grace period.
func (e *Environment) IsDeleted() bool { return e.rec.DeleteAfter != nil }

func (e *Environment) IsExpired(now time.Time) bool {
	return e.IsDeleted() && !e.rec.DeleteAfter.After(now)
}

// DeleteAfterFrom is when an environment deleted at now is removed for good.
func DeleteAfterFrom(now time.Time) time.Time { return now.Add(softDeleteGrace) }

// AssertRestorable refuses an environment whose grace period has run out.
func (e *Environment) AssertRestorable(now time.Time) error {
	if e.IsExpired(now) {
		return errutil.BadRequest("Cannot restore environment: its deletion grace period has already elapsed.").WithName("RestoreEnvironment")
	}
	return nil
}

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// ValidateSlug is slugSchema({ max: 64 }) of the TS backend. field names the input in the refusal.
func ValidateSlug(slug, field string) error {
	switch {
	case len(slug) < 1:
		return errutil.Invalid("Slug field must be at least 1 lowercase character", field)
	case len(slug) > 64:
		return errutil.Invalid("Slug field must be at most 64 lowercase characters", field)
	case !slugPattern.MatchString(slug):
		return errutil.Invalid("Slug field can only contain lowercase letters, numbers, and hyphens", field)
	}
	return nil
}

// AssertSlugFree refuses a slug another environment of the project holds. holder is nil when
// nobody does.
func AssertSlugFree(slug string, holder *Environment, operation string) error {
	if holder == nil {
		return nil
	}
	if holder.IsDeleted() {
		return errutil.BadRequest(
			"Environment slug '%s' is held by a pending-deletion environment. Permanently delete that environment first, then retry.", slug).
			WithName(operation)
	}
	return errutil.BadRequest("Environment with slug already exists").WithName(operation)
}
