package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/validate"
)

const (
	deleteProtectedMessage = "Identity has delete protection"
	// IdentityDisabledMessage follows a "Failed to authenticate: " / "Failed to authorize: " prefix.
	IdentityDisabledMessage = "this machine identity is disabled. Ask an admin to enable it."
)

// IdentityRecord is a machine identity as stored.
type IdentityRecord struct {
	ID    uuid.UUID
	Name  string
	OrgID uuid.UUID
	// ProjectID is set for a project-managed identity: it lives in that project and is managed only from there.
	ProjectID           *string
	HasDeleteProtection bool
	// IsDisabled: the identity cannot log in and its existing tokens are refused until it is enabled again.
	IsDisabled bool
	// AuthMethod is a legacy column, no longer written.
	AuthMethod *string
	CreatedAt  time.Time
	UpdatedAt  time.Time
	// Version is the row's Postgres xmin as read; empty until the row is stored.
	Version string
}

// Identity is a machine identity. Its memberships, roles and auth methods live elsewhere.
type Identity struct {
	rec IdentityRecord
}

type NewIdentityInput struct {
	Name                string
	OrgID               uuid.UUID
	ProjectID           *string
	HasDeleteProtection bool
	IsDisabled          bool
}

func NewIdentity(in NewIdentityInput, now time.Time) (*Identity, error) {
	if err := assertNameIsLogSafe(in.Name); err != nil {
		return nil, err
	}
	return &Identity{rec: IdentityRecord{
		ID: uuid.New(), Name: in.Name, OrgID: in.OrgID, ProjectID: in.ProjectID,
		HasDeleteProtection: in.HasDeleteProtection, IsDisabled: in.IsDisabled,
		CreatedAt: now, UpdatedAt: now,
	}}, nil
}

func RestoreIdentity(rec IdentityRecord) *Identity { return &Identity{rec: rec} }

func (i *Identity) Record() IdentityRecord    { return i.rec }
func (i *Identity) ID() uuid.UUID             { return i.rec.ID }
func (i *Identity) Name() string              { return i.rec.Name }
func (i *Identity) OrgID() uuid.UUID          { return i.rec.OrgID }
func (i *Identity) ProjectID() *string        { return i.rec.ProjectID }
func (i *Identity) HasDeleteProtection() bool { return i.rec.HasDeleteProtection }
func (i *Identity) IsDisabled() bool          { return i.rec.IsDisabled }
func (i *Identity) IsProjectManaged() bool    { return i.rec.ProjectID != nil }

// IsOwnedBy tells an identity the org owns from one reaching it through a membership from its parent org.
func (i *Identity) IsOwnedBy(orgID uuid.UUID) bool { return i.rec.OrgID == orgID }

// AssertNotProjectManaged guards org-level changes: a project-managed identity is managed by its project.
func (i *Identity) AssertNotProjectManaged() error {
	if i.IsProjectManaged() {
		return errutil.BadRequest("Identity is managed by project")
	}
	return nil
}

// AssertDeletable refuses with the v1 wording; the v2 API passes its own, and clients match on both.
func (i *Identity) AssertDeletable(refusal string) error {
	if !i.rec.HasDeleteProtection {
		return nil
	}
	if refusal == "" {
		refusal = deleteProtectedMessage
	}
	return errutil.BadRequest("%s", refusal)
}

// AssertCanBeRenamedTo checks only a new name, so an identity named before the rule existed keeps its name.
func (i *Identity) AssertCanBeRenamedTo(name string) error {
	if name == i.rec.Name {
		return nil
	}
	return assertNameIsLogSafe(name)
}

func (i *Identity) Rename(name string, now time.Time) error {
	if name == i.rec.Name {
		return nil
	}
	if err := assertNameIsLogSafe(name); err != nil {
		return err
	}
	i.rec.Name = name
	i.rec.UpdatedAt = now
	return nil
}

func (i *Identity) SetDeleteProtection(enabled bool, now time.Time) {
	if i.rec.HasDeleteProtection == enabled {
		return
	}
	i.rec.HasDeleteProtection = enabled
	i.rec.UpdatedAt = now
}

func (i *Identity) Disable(now time.Time) {
	if i.rec.IsDisabled {
		return
	}
	i.rec.IsDisabled = true
	i.rec.UpdatedAt = now
}

func (i *Identity) Enable(now time.Time) {
	if !i.rec.IsDisabled {
		return
	}
	i.rec.IsDisabled = false
	i.rec.UpdatedAt = now
}

// LoginRefusalDetails is what the auth failure metric and the failed-login audit read about the identity.
type LoginRefusalDetails struct {
	ReasonCode   string `json:"reasonCode"`
	IdentityID   string `json:"identityId"`
	OrgID        string `json:"orgId"`
	IdentityName string `json:"identityName"`
}

// LoginRefusal is a refused login (401) carrying LoginRefusalDetails.
func (i *Identity) LoginRefusal(message, reasonCode string) *errutil.Error {
	return errutil.Unauthorized("%s", message).WithDetails(LoginRefusalDetails{
		ReasonCode: reasonCode, IdentityID: i.rec.ID.String(), OrgID: i.rec.OrgID.String(), IdentityName: i.rec.Name,
	})
}

func (i *Identity) AssertNotDisabled() error {
	if !i.rec.IsDisabled {
		return nil
	}
	return i.LoginRefusal("Failed to authenticate: "+IdentityDisabledMessage, "identity_disabled")
}

func assertNameIsLogSafe(name string) error {
	if validate.ContainsLogUnsafeCharacters(name) {
		return errutil.BadRequest("%s", validate.LogUnsafeTextMessage)
	}
	return nil
}
