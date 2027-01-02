package models

import (
	"strings"
	"time"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	org "github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type Record struct {
	ID, RootID, ParentID uuid.UUID
	Name, Slug           string
	CreatedAt, UpdatedAt time.Time
}

type Change struct{ Name, Slug *string }

func (c Change) Validate() (Change, error) {
	if c.Name != nil {
		name, err := org.ValidateName(*c.Name)
		if err != nil {
			return Change{}, err
		}
		c.Name = &name
	}
	if c.Slug != nil {
		slug := strings.TrimSpace(*c.Slug)
		switch {
		case slug == "":
			return Change{}, errutil.Invalid("Slug field must be at least 1 lowercase character", "slug")
		case len([]rune(slug)) > 64:
			return Change{}, errutil.Invalid("Slug field must be at most 64 lowercase characters", "slug")
		case accesscontrol.Slugify(slug) != slug:
			return Change{}, errutil.Invalid("Slug field can only contain lowercase letters, numbers, and hyphens", "slug")
		}
		c.Slug = &slug
	}
	return c, nil
}

func (c Change) WithDerivedSlug() Change {
	if c.Slug == nil && c.Name != nil {
		slug := accesscontrol.Slugify(*c.Name)
		c.Slug = &slug
	}
	return c
}

func New(name, slug string, root, parent uuid.UUID, now time.Time) *Record {
	return &Record{ID: uuid.New(), RootID: root, ParentID: parent, Name: name, Slug: slug, CreatedAt: now, UpdatedAt: now}
}

func FromOrganization(o *org.Organization) *Record {
	r := o.Record()
	return &Record{ID: r.ID, RootID: o.RootID(), ParentID: *r.ParentOrgID, Name: r.Name, Slug: r.Slug, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
}

func NotFound() error { return errutil.BadRequest("Sub-organization not found") }

func (r *Record) CheckSlug(slug string, holder *org.Organization) error {
	if holder != nil && holder.ID() != r.ID {
		return errutil.BadRequest("Sub-organization with slug %q already exists", slug)
	}
	return nil
}
