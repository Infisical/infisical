// Package models holds the PAM account template: an account type plus the policies, settings and default
// gateway/recording bindings every account created from it inherits.
package models

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/errutil"
)

// Record is the stored template. Policies and Settings are the raw JSON documents (nil for SQL NULL):
// both are open-ended maps the frontend round-trips, so the model reads only the keys it has rules for.
type Record struct {
	ID                    uuid.UUID
	ProjectID             string
	Name                  string
	Description           *string
	Type                  accounttype.Type
	Policies              json.RawMessage
	Settings              json.RawMessage
	GatewayID             *uuid.UUID
	GatewayPoolID         *uuid.UUID
	RecordingConnectionID *uuid.UUID
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

type Template struct{ r Record }

// Restore rebuilds a template from stored data; only stores call it.
func Restore(r *Record) *Template { return &Template{r: *r} }

// NewInput is what creating a template takes; Settings is the caller's input before defaults are seeded.
type NewInput struct {
	ProjectID             string
	Name                  string
	Description           *string
	Type                  accounttype.Type
	Policies              json.RawMessage
	Settings              json.RawMessage
	GatewayID             *uuid.UUID
	GatewayPoolID         *uuid.UUID
	RecordingConnectionID *uuid.UUID
}

// New validates the settings against the type and seeds the defaults a new template starts with: a daily
// heartbeat and built-in session log masking where the type's logs can be masked.
func New(in *NewInput) (*Template, error) {
	if err := ValidateSettings(in.Type, in.Settings); err != nil {
		return nil, err
	}
	settings, err := seedSettings(in.Type, in.Settings)
	if err != nil {
		return nil, err
	}
	return &Template{r: Record{
		ID: uuid.New(), ProjectID: in.ProjectID, Name: in.Name, Description: in.Description, Type: in.Type,
		Policies: in.Policies, Settings: settings, GatewayID: in.GatewayID, GatewayPoolID: in.GatewayPoolID,
		RecordingConnectionID: in.RecordingConnectionID,
	}}, nil
}

func (t *Template) Record() Record                    { return t.r }
func (t *Template) ID() uuid.UUID                     { return t.r.ID }
func (t *Template) ProjectID() string                 { return t.r.ProjectID }
func (t *Template) Name() string                      { return t.r.Name }
func (t *Template) Type() accounttype.Type            { return t.r.Type }
func (t *Template) Policies() json.RawMessage         { return t.r.Policies }
func (t *Template) GatewayID() *uuid.UUID             { return t.r.GatewayID }
func (t *Template) GatewayPoolID() *uuid.UUID         { return t.r.GatewayPoolID }
func (t *Template) RecordingConnectionID() *uuid.UUID { return t.r.RecordingConnectionID }
func (t *Template) Settings() Settings                { return ParseSettings(t.r.Settings) }
func (t *Template) RawSettings() json.RawMessage      { return t.r.Settings }

// BelongsTo reports whether the template lives in the project; a template of another project is reported as
// not found, never as forbidden.
func (t *Template) BelongsTo(projectID string) bool { return t.r.ProjectID == projectID }

// Change is a partial update. A nil field is left as is; a set pointer-to-nil clears a nullable column.
type Change struct {
	Name                  *string
	Description           **string
	Policies              json.RawMessage
	Settings              json.RawMessage
	GatewayID             **uuid.UUID
	GatewayPoolID         **uuid.UUID
	RecordingConnectionID **uuid.UUID
}

// Apply validates the change against the template's type and applies it. Settings replace the stored
// document as a whole, as the TS service does.
func (t *Template) Apply(c *Change) error {
	if c.Settings != nil {
		if err := ValidateSettings(t.r.Type, c.Settings); err != nil {
			return err
		}
		t.r.Settings = c.Settings
	}
	if c.Name != nil {
		t.r.Name = *c.Name
	}
	if c.Description != nil {
		t.r.Description = *c.Description
	}
	if c.Policies != nil {
		t.r.Policies = c.Policies
	}
	if c.GatewayID != nil {
		t.r.GatewayID = *c.GatewayID
	}
	if c.GatewayPoolID != nil {
		t.r.GatewayPoolID = *c.GatewayPoolID
	}
	if c.RecordingConnectionID != nil {
		t.r.RecordingConnectionID = *c.RecordingConnectionID
	}
	return nil
}

// RotationImpact is how many of a template's accounts rotate on schedule and how many lack a rotation
// account. It only means something for rotatable types.
type RotationImpact struct {
	WillRotate           int
	NeedsRotationAccount int
}

// Stats is what the template's accounts look like from the template's point of view.
type Stats struct {
	AccountCount int
	RotationImpact
}

// Impact hides the rotation counts of a type that never rotates.
func (t *Template) Impact(stats Stats) RotationImpact {
	if !t.r.Type.Rotatable() {
		return RotationImpact{}
	}
	return stats.RotationImpact
}

// NameTakenMessage is the refusal when the project already has a template with the name.
func NameTakenMessage(name string) string {
	return fmt.Sprintf("An account template named %q already exists in this project", name)
}

// NotFoundMessage is the refusal for a template that does not exist in the caller's project.
func NotFoundMessage(id uuid.UUID) string {
	return fmt.Sprintf("Account template with ID '%s' not found", id)
}

// InUse refuses deleting a template accounts still reference.
func (t *Template) InUse(accountCount int) error {
	if accountCount == 0 {
		return nil
	}
	return errutil.BadRequest("Cannot delete template %q because %d account(s) still reference it", t.r.Name, accountCount)
}

func rotatableNames() string {
	names := make([]string, 0, len(accounttype.Rotatable()))
	for _, t := range accounttype.Rotatable() {
		names = append(names, t.Name())
	}
	return strings.Join(names, ", ")
}
