package models

import (
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/validate"
)

const (
	deleteProtectedMessage = "Identity has delete protection"
	logUnsafeTextMessage   = "Value cannot contain control, escape, bidirectional or zero-width characters"
	// IdentityDisabledMessage ends every refusal a disabled identity gets.
	IdentityDisabledMessage = "this machine identity is disabled. Ask an admin to enable it."
)

// IdentityRecord is the identities row.
type IdentityRecord struct {
	ID    string
	Name  string
	OrgID string
	// ProjectID is set for a project-managed identity: it lives in that project and is managed only from there.
	ProjectID           *string
	HasDeleteProtection bool
	// IsDisabled: a disabled identity cannot log in, and its existing tokens are refused until it is enabled again.
	IsDisabled bool
	// AuthMethod is a legacy column, no longer written.
	AuthMethod *string
	CreatedAt  time.Time
	UpdatedAt  time.Time
	// Version is the row's Postgres xmin as read; empty until the row is stored.
	Version string
}

// Identity is a machine identity. Its memberships, roles and auth methods live
// elsewhere and are read separately.
type Identity struct{ r IdentityRecord }

type NewIdentityInput struct {
	Name                string
	OrgID               string
	ProjectID           *string
	HasDeleteProtection bool
	IsDisabled          bool
}

func NewIdentity(in NewIdentityInput, now time.Time) (*Identity, error) {
	if err := assertNameIsLogSafe(in.Name); err != nil {
		return nil, err
	}
	return &Identity{r: IdentityRecord{
		ID: uuid.NewString(), Name: in.Name, OrgID: in.OrgID, ProjectID: in.ProjectID,
		HasDeleteProtection: in.HasDeleteProtection, IsDisabled: in.IsDisabled, CreatedAt: now, UpdatedAt: now,
	}}, nil
}

func RestoreIdentity(r IdentityRecord) *Identity { return &Identity{r: r} }

func assertNameIsLogSafe(name string) error {
	if validate.ContainsLogUnsafeCharacters(name) {
		return errutil.BadRequest(logUnsafeTextMessage)
	}
	return nil
}

func (i *Identity) ID() string                { return i.r.ID }
func (i *Identity) Name() string              { return i.r.Name }
func (i *Identity) OrgID() string             { return i.r.OrgID }
func (i *Identity) ProjectID() *string        { return i.r.ProjectID }
func (i *Identity) HasDeleteProtection() bool { return i.r.HasDeleteProtection }
func (i *Identity) IsDisabled() bool          { return i.r.IsDisabled }
func (i *Identity) CreatedAt() time.Time      { return i.r.CreatedAt }
func (i *Identity) UpdatedAt() time.Time      { return i.r.UpdatedAt }
func (i *Identity) Version() string           { return i.r.Version }
func (i *Identity) Record() IdentityRecord    { return i.r }
func (i *Identity) IsProjectManaged() bool    { return i.r.ProjectID != nil }

// IsOwnedBy reports an identity owned by the org, as opposed to one reaching it
// through a membership from its parent org.
// IsManagedBy reports whether the project owns the identity.
func (i *Identity) IsManagedBy(projectID string) bool {
	return i.r.ProjectID != nil && *i.r.ProjectID == projectID
}

func (i *Identity) IsOwnedBy(orgID string) bool { return i.r.OrgID == orgID }

// AssertNotProjectManaged refuses org-level changes to a project-managed identity.
func (i *Identity) AssertNotProjectManaged() error {
	if i.IsProjectManaged() {
		return errutil.BadRequest("Identity is managed by project")
	}
	return nil
}

// AssertDeletable refuses a delete-protected identity. The v1 and v2 APIs word
// the refusal differently and clients match on both; "" is the default wording.
func (i *Identity) AssertDeletable(refusal string) error {
	if !i.r.HasDeleteProtection {
		return nil
	}
	if refusal == "" {
		refusal = deleteProtectedMessage
	}
	return errutil.BadRequest("%s", refusal)
}

// AssertCanBeRenamedTo checks only a new name, so an identity named before the
// rule existed can keep its name.
func (i *Identity) AssertCanBeRenamedTo(name string) error {
	if name == i.r.Name {
		return nil
	}
	return assertNameIsLogSafe(name)
}

func (i *Identity) Rename(name string, now time.Time) error {
	if name == i.r.Name {
		return nil
	}
	if err := assertNameIsLogSafe(name); err != nil {
		return err
	}
	i.r.Name = name
	i.r.UpdatedAt = now
	return nil
}

func (i *Identity) SetDeleteProtection(on bool, now time.Time) {
	if i.r.HasDeleteProtection == on {
		return
	}
	i.r.HasDeleteProtection = on
	i.r.UpdatedAt = now
}

func (i *Identity) Disable(now time.Time) {
	if i.r.IsDisabled {
		return
	}
	i.r.IsDisabled = true
	i.r.UpdatedAt = now
}

func (i *Identity) Enable(now time.Time) {
	if !i.r.IsDisabled {
		return
	}
	i.r.IsDisabled = false
	i.r.UpdatedAt = now
}

// LoginRefusalDetails is what the auth failure metric and the failed login
// audit read about a refused login. It travels as the cause of the 401, which
// is never sent to the client. The identity fields are empty when the
// credential named no identity.
type LoginRefusalDetails struct {
	ReasonCode   string
	IdentityID   string
	OrgID        string
	IdentityName string
}

func (d *LoginRefusalDetails) Error() string { return "login refused: " + d.ReasonCode }

// LoginRefusalOf returns the details of a refused login, or nil for any other error.
func LoginRefusalOf(err error) *LoginRefusalDetails {
	var details *LoginRefusalDetails
	if errors.As(err, &details) {
		return details
	}
	return nil
}

// UnidentifiedLoginRefusal is a refused login (401) whose credential named no identity.
func UnidentifiedLoginRefusal(message, reasonCode string) *errutil.Error {
	return errutil.Unauthorized("%s", message).WithErr(&LoginRefusalDetails{ReasonCode: reasonCode})
}

// LoginRefusal is a refused login (401) carrying LoginRefusalDetails. name
// overrides the error name when not empty.
func (i *Identity) LoginRefusal(message, reasonCode, name string) *errutil.Error {
	e := errutil.Unauthorized("%s", message).WithErr(&LoginRefusalDetails{
		ReasonCode: reasonCode, IdentityID: i.r.ID, OrgID: i.r.OrgID, IdentityName: i.r.Name,
	})
	if name != "" {
		e = e.WithName(name)
	}
	return e
}

func (i *Identity) AssertNotDisabled() error {
	if !i.r.IsDisabled {
		return nil
	}
	return i.LoginRefusal("Failed to authenticate: "+IdentityDisabledMessage, "identity_disabled", "")
}
