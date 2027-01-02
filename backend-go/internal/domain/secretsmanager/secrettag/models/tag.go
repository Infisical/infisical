// Package models holds the secret tag and its rules.
// Spec: backend/src/services/secret-tag/.
//
// A tag is a label a project defines once and attaches to many secrets. Its slug is what users and
// permission conditions refer to, so the slug format and the per-project cap are rules of the tag
// itself and live here; uniqueness needs the project's other tags, so the service checks it.
package models

import (
	"regexp"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Record is a tag as stored. Stores build it from a row and pass it to Restore.
type Record struct {
	ID                 uuid.UUID
	Slug               string
	Color              *string
	ProjectID          string
	CreatedBy          *uuid.UUID
	CreatedByActorType string
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// Tag labels secrets within a project. Slug is unique per project.
type Tag struct {
	rec Record
}

// NewInput is what creating a tag needs.
type NewInput struct {
	ProjectID          string
	Slug               string
	Color              string
	CreatedBy          uuid.UUID
	CreatedByActorType string
}

// New validates in and returns a tag that has not been stored yet.
func New(in NewInput) (*Tag, error) {
	if err := validateSlug(in.Slug); err != nil {
		return nil, err
	}
	return &Tag{rec: Record{
		ID: uuid.New(), Slug: in.Slug, Color: &in.Color, ProjectID: in.ProjectID,
		CreatedBy: &in.CreatedBy, CreatedByActorType: in.CreatedByActorType,
		CreatedAt: time.Time{}, UpdatedAt: time.Time{},
	}}, nil
}

// Restore rebuilds a tag from stored data without validating it. Only stores call it.
func Restore(rec Record) *Tag { return &Tag{rec: rec} }

// Record returns the tag as stores and handlers read it.
func (t *Tag) Record() Record { return t.rec }

func (t *Tag) ID() uuid.UUID     { return t.rec.ID }
func (t *Tag) Slug() string      { return t.rec.Slug }
func (t *Tag) ProjectID() string { return t.rec.ProjectID }

// Rename changes the slug, refusing one the API would not accept.
func (t *Tag) Rename(slug string) error {
	if err := validateSlug(slug); err != nil {
		return err
	}
	t.rec.Slug = slug
	return nil
}

// Recolor changes the color shown beside the tag.
func (t *Tag) Recolor(color string) { t.rec.Color = &color }

var slugPattern = regexp.MustCompile(`^[a-zA-Z0-9]+(?:[-_:][a-zA-Z0-9]+)*$`)

// validateSlug enforces the slug format accepted by the API (slugSchema in the TS backend).
func validateSlug(slug string) error {
	if len(slug) < 1 || len(slug) > 64 || !slugPattern.MatchString(slug) {
		return errutil.Invalid("Slug must be 1-64 characters: letters, numbers, and single -, _ or : separators", "slug")
	}
	return nil
}

// CheckRoomForOneMore refuses a new tag when the project already holds limit tags. A nil limit
// means the plan does not cap tags.
func CheckRoomForOneMore(limit *int, used int) error {
	if limit == nil || used+1 <= *limit {
		return nil
	}
	return errutil.BadRequest(
		"Project already has the maximum of %d tags. Delete tags you no longer use before creating another.", *limit).
		WithName("ResourceLimitExceeded").
		WithDetails(map[string]any{"limit": "tagsPerProject", "max": *limit, "used": used, "adding": 1})
}
