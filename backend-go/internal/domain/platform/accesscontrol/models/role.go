package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// RoleOwner is the organization or project a custom role belongs to. Exactly one field is set.
type RoleOwner struct {
	OrgID     uuid.UUID
	ProjectID string
}

func OrgRoles(orgID uuid.UUID) RoleOwner      { return RoleOwner{OrgID: orgID} }
func ProjectRoles(projectID string) RoleOwner { return RoleOwner{ProjectID: projectID} }
func (o RoleOwner) IsProject() bool           { return o.ProjectID != "" }

// RoleRecord is a stored custom role. Permissions are packed rules.
type RoleRecord struct {
	ID          uuid.UUID
	Name        string
	Slug        string
	Description *string
	Permissions []byte
	Owner       RoleOwner
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

// Role is a custom role. Built-in roles are not stored; their scope owners define them in code.
type Role struct {
	record RoleRecord
}

type NewRoleInput struct {
	Owner       RoleOwner
	Name        string
	Slug        string
	Description *string
	Rules       []casl.Rule
}

func NewRole(in NewRoleInput, now time.Time) (*Role, error) {
	permissions, err := packSafeRules("Role Creation", in.Rules)
	if err != nil {
		return nil, err
	}
	return &Role{record: RoleRecord{
		ID: uuid.New(), Name: in.Name, Slug: in.Slug, Description: in.Description, Permissions: permissions,
		Owner: in.Owner, CreatedAt: now, UpdatedAt: now,
	}}, nil
}

// CopyStoredRole copies a role that was checked when it was saved (a project template's) to a new
// owner, so its rules are not checked again.
func CopyStoredRole(owner RoleOwner, name, slug string, permissions []byte, now time.Time) *Role {
	return &Role{record: RoleRecord{
		ID: uuid.New(), Name: name, Slug: slug, Permissions: permissions, Owner: owner, CreatedAt: now, UpdatedAt: now,
	}}
}

func RestoreRole(record RoleRecord) *Role { return &Role{record: record} }

func (r *Role) Record() RoleRecord { return r.record }
func (r *Role) ID() uuid.UUID      { return r.record.ID }
func (r *Role) Slug() string       { return r.record.Slug }
func (r *Role) Name() string       { return r.record.Name }
func (r *Role) Owner() RoleOwner   { return r.record.Owner }

// RoleChanges names the fields to change; nil fields stay as they are. ClearDescription removes it.
type RoleChanges struct {
	Name             *string
	Slug             *string
	Description      *string
	ClearDescription bool
	// Rules replaces every rule when non-nil, even when empty.
	Rules []casl.Rule
}

func (r *Role) Change(changes RoleChanges) error {
	if changes.Rules != nil {
		permissions, err := packSafeRules("Role Update", changes.Rules)
		if err != nil {
			return err
		}
		r.record.Permissions = permissions
	}
	if changes.Name != nil {
		r.record.Name = *changes.Name
	}
	if changes.Slug != nil {
		r.record.Slug = *changes.Slug
	}
	if changes.Description != nil {
		r.record.Description = changes.Description
	}
	if changes.ClearDescription {
		r.record.Description = nil
	}
	return nil
}

func (r *Role) Rules() ([]casl.Rule, error) { return casl.UnpackRules(r.record.Permissions) }

func (r *Role) Grant() Grant { return CustomGrant(r.record.Permissions) }

// packSafeRules packs rules for storage, refusing any that template something other than the
// identity's own attributes: a stored rule is rendered for whoever holds it.
func packSafeRules(templateName string, rules []casl.Rule) ([]byte, error) {
	packed, err := casl.PackRules(rules)
	if err != nil {
		return nil, errutil.BadRequest("Template sanitization failed: %s", templateName).WithErr(err)
	}
	if !casl.OnlyIdentityTemplates(string(packed)) {
		return nil, errutil.BadRequest("Template sanitization failed: %s", templateName)
	}
	return packed, nil
}
