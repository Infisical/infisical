// Package models holds saved certificate inventory views: a named set of inventory filters and columns a user
// keeps for themselves or shares with the project (or with one PKI application of it).
package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type Record struct {
	ID              uuid.UUID
	ProjectID       string
	ApplicationID   *uuid.UUID
	Name            string
	Filters         []byte
	Columns         []byte
	CreatedByUserID *uuid.UUID
	IsShared        bool
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// Filters is the stored filter document; FiltersApplications says whether it narrows by PKI application.
type Filters struct {
	JSON                []byte
	FiltersApplications bool
}

type View struct{ r Record }

func RestoreView(r Record) *View { return &View{r: r} }

func (v *View) Record() Record { return v.r }

func (v *View) ID() uuid.UUID             { return v.r.ID }
func (v *View) ProjectID() string         { return v.r.ProjectID }
func (v *View) ApplicationID() *uuid.UUID { return v.r.ApplicationID }
func (v *View) Name() string              { return v.r.Name }
func (v *View) IsShared() bool            { return v.r.IsShared }

func assertFilterAllowed(applicationID *uuid.UUID, f Filters) error {
	if applicationID != nil && f.FiltersApplications {
		return errutil.BadRequest("Application filter is only available on project-wide inventory views.")
	}
	return nil
}

// NewView creates a view owned by creator; columns is nil when the view keeps the default columns.
func NewView(projectID string, applicationID *uuid.UUID, name string, filters Filters, columns []byte, creator uuid.UUID, isShared bool) (*View, error) {
	if err := assertFilterAllowed(applicationID, filters); err != nil {
		return nil, err
	}
	return &View{r: Record{
		ID: uuid.New(), ProjectID: projectID, ApplicationID: applicationID, Name: name, Filters: filters.JSON,
		Columns: columns, CreatedByUserID: &creator, IsShared: isShared,
	}}, nil
}

// BelongsTo reports whether the view is in the project; a view of another project reads as missing.
func (v *View) BelongsTo(projectID string) bool { return v.r.ProjectID == projectID }

func (v *View) isOwnedBy(userID uuid.UUID) bool {
	return v.r.CreatedByUserID != nil && *v.r.CreatedByUserID == userID
}

func (v *View) AssertDeletableBy(userID uuid.UUID) error {
	if !v.isOwnedBy(userID) {
		return errutil.BadRequest("You can only delete your own views")
	}
	return nil
}

// Change is an edit of a view; a nil field keeps the current value.
type Change struct {
	Name     *string
	Filters  *Filters
	Columns  []byte
	IsShared *bool
}

func (v *View) Edit(userID uuid.UUID, c Change) error {
	if !v.isOwnedBy(userID) {
		return errutil.BadRequest("You can only update your own views")
	}
	if c.Filters != nil {
		if err := assertFilterAllowed(v.r.ApplicationID, *c.Filters); err != nil {
			return err
		}
		v.r.Filters = c.Filters.JSON
	}
	if c.Name != nil {
		v.r.Name = *c.Name
	}
	if c.Columns != nil {
		v.r.Columns = c.Columns
	}
	if c.IsShared != nil {
		v.r.IsShared = *c.IsShared
	}
	return nil
}

// DuplicateNameError is the message for a name another view in the same scope already has. shared is the
// sharing the request asked for, so an edit that leaves sharing unchanged gets the personal message.
func DuplicateNameError(shared bool) error {
	if shared {
		return errutil.BadRequest("A shared view with this name already exists in this project")
	}
	return errutil.BadRequest("You already have a view with this name")
}
