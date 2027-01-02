// Package models holds the project template: roles, environments and project-managed identities an
// org copies into each new project, plus the org users, groups and identities it adds as members.
// Roles are kept packed (CASL packRules) exactly as the TS backend stores them, so project create can
// copy them unchanged.
package models

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/validate"
)

// DefaultName is Infisical's built-in template, listed for every project type and never stored.
const DefaultName = "default"

// DefaultID is the fixed id the TS backend gives the built-in template.
const DefaultID = "b11b49a9-09a9-4443-916a-4246f9ff2c69"

const maxManagedIdentityNameLength = 255

type Environment struct {
	Name     string
	Slug     string
	Position int
}

func defaultEnvironments() []Environment {
	return []Environment{
		{Name: "Development", Slug: "dev", Position: 1},
		{Name: "Staging", Slug: "staging", Position: 2},
		{Name: "Production", Slug: "prod", Position: 3},
	}
}

// PackedRole is a template role with its permissions packed as stored.
type PackedRole struct {
	Slug        string
	Name        string
	Permissions json.RawMessage
}

type ManagedIdentity struct {
	Name  string
	Roles []string
}

type UserMember struct {
	MembershipID uuid.UUID
	Username     string
	Roles        []string
}

type GroupMember struct {
	GroupID   uuid.UUID
	GroupSlug string
	Roles     []string
}

type IdentityMember struct {
	IdentityID   uuid.UUID
	IdentityName string
	Roles        []string
}

// Members are the template's stored members, with the names joined for display.
type Members struct {
	Users      []UserMember
	Groups     []GroupMember
	Identities []IdentityMember
}

// MemberWrites replaces each member kind that is non-nil; a nil kind is left as stored.
type MemberWrites struct {
	Users      []UserMember
	Groups     []GroupMember
	Identities []IdentityMember
}

// Record is the stored row. Nil Environments or ManagedIdentities are stored as null.
type Record struct {
	ID                uuid.UUID
	OrgID             uuid.UUID
	Name              string
	Description       *string
	Type              projectmodels.Type
	Roles             []PackedRole
	Environments      []Environment
	ManagedIdentities []ManagedIdentity
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

type Template struct {
	r Record
}

// SupportsTemplates refuses project types that cannot have templates.
func SupportsTemplates(t projectmodels.Type) error {
	switch t {
	case projectmodels.TypeCertificateManager:
		return errutil.BadRequest("Certificate Manager project templates are not supported")
	case projectmodels.TypeAgentVault:
		return errutil.BadRequest("Agent Vault project templates are not supported")
	case projectmodels.TypeIacManagement:
		return errutil.BadRequest("Infrastructure Management project templates are not supported")
	default:
		return nil
	}
}

// CarriesEnvironments reports whether templates of this project type define environments.
func CarriesEnvironments(t projectmodels.Type) bool {
	return t == projectmodels.TypeSecretManager
}

// EnvironmentLimit is the plan's environment cap, nil when unlimited.
type EnvironmentLimit struct {
	Limit   *int
	Exceeds func(count int) bool
}

// ContentCheck is what a create or update sets on the roles and environments.
type ContentCheck struct {
	Type            projectmodels.Type
	Creating        bool
	EnvironmentsSet bool
	Environments    []Environment
	RoleTemplates   []string
}

// AssertValidContent checks role permission templates, the product's template rules and the plan's
// environment limit, in the TS order.
func AssertValidContent(c ContentCheck, limit EnvironmentLimit, assertSafeRole func(permissions string) error) error {
	for _, permissions := range c.RoleTemplates {
		if err := assertSafeRole(permissions); err != nil {
			return err
		}
	}
	if c.Creating {
		if err := SupportsTemplates(c.Type); err != nil {
			return err
		}
	}
	if c.EnvironmentsSet && c.Environments != nil && !CarriesEnvironments(c.Type) {
		return errutil.BadRequest("Cannot configure environments for non-SecretManager project templates")
	}
	if !c.Creating && CarriesEnvironments(c.Type) && c.EnvironmentsSet && c.Environments == nil {
		return errutil.BadRequest("Environments cannot be removed for SecretManager project templates")
	}
	action := "update"
	if c.Creating {
		action = "create"
	}
	if c.Environments != nil && limit.Exceeds != nil && limit.Exceeds(len(c.Environments)) {
		shown := "null"
		if limit.Limit != nil {
			shown = fmt.Sprint(*limit.Limit)
		}
		return errutil.BadRequest("Failed to %s project template due to environment count exceeding your current limit of %s. Contact Infisical to increase limit.", action, shown)
	}
	return nil
}

// AssertManagedIdentityNames refuses duplicate names and, for names not already on the template,
// names too long or carrying invisible characters.
func AssertManagedIdentityNames(identities []ManagedIdentity, existing []string) error {
	seen := map[string]bool{}
	for _, identity := range identities {
		lower := strings.ToLower(identity.Name)
		if seen[lower] {
			return errutil.BadRequest("Project-managed identity names must be unique within the template")
		}
		seen[lower] = true
	}
	for _, identity := range identities {
		if slices.Contains(existing, identity.Name) {
			continue
		}
		units := utf16.Encode([]rune(identity.Name))
		if len(units) > maxManagedIdentityNameLength {
			prefix := string(utf16.Decode(units[:32]))
			return errutil.BadRequest("Project-managed identity name %q is too long", prefix+"...")
		}
		if validate.ContainsLogUnsafeCharacters(identity.Name) {
			return errutil.BadRequest("Project-managed identity name: %s", validate.LogUnsafeTextMessage)
		}
	}
	return nil
}

// MemberRoles is one member's label and the role slugs it is given.
type MemberRoles struct {
	Label string
	Roles []string
}

// AssertMemberRoles refuses a role that is neither built in nor one of the template's roles.
func AssertMemberRoles(members []MemberRoles, kind string, templateRoleSlugs []string, isBuiltIn func(string) bool) error {
	for _, m := range members {
		for _, slug := range m.Roles {
			if !isBuiltIn(slug) && !slices.Contains(templateRoleSlugs, slug) {
				return errutil.BadRequest("%s %q references invalid role slug %q. Role must be a predefined role or defined in the template roles.", kind, m.Label, slug)
			}
		}
	}
	return nil
}

// NewInput is a template as created.
type NewInput struct {
	OrgID             uuid.UUID
	Name              string
	Description       *string
	Type              projectmodels.Type
	Roles             []PackedRole
	EnvironmentsSet   bool
	Environments      []Environment
	ManagedIdentities []ManagedIdentity
}

// New builds a template. Secrets Management templates get the default environments when none are sent.
func New(in NewInput, now time.Time) *Template {
	envs := in.Environments
	if CarriesEnvironments(in.Type) && !in.EnvironmentsSet {
		envs = defaultEnvironments()
	}
	var managed []ManagedIdentity
	if len(in.ManagedIdentities) > 0 {
		managed = slices.Clone(in.ManagedIdentities)
	}
	roles := in.Roles
	if roles == nil {
		roles = []PackedRole{}
	}
	return &Template{r: Record{
		ID: uuid.New(), OrgID: in.OrgID, Name: in.Name, Description: in.Description, Type: in.Type,
		Roles: slices.Clone(roles), Environments: slices.Clone(envs), ManagedIdentities: managed,
		CreatedAt: now, UpdatedAt: now,
	}}
}

// Restore rebuilds a stored template.
func Restore(r Record) *Template {
	if r.Roles == nil {
		r.Roles = []PackedRole{}
	}
	return &Template{r: r}
}

// Default is Infisical's built-in template for a project type.
func Default(orgID uuid.UUID, t projectmodels.Type, now time.Time) *Template {
	description := fmt.Sprintf("Infisical's %s default project template", t)
	var envs []Environment
	if CarriesEnvironments(t) {
		envs = defaultEnvironments()
	}
	return &Template{r: Record{
		ID: uuid.MustParse(DefaultID), OrgID: orgID, Name: DefaultName, Description: &description, Type: t,
		Roles: []PackedRole{}, Environments: envs, CreatedAt: now, UpdatedAt: now,
	}}
}

// IsReservedName reports a name taken by an Infisical template.
func IsReservedName(name string) bool { return name == DefaultName }

func (t *Template) ID() uuid.UUID               { return t.r.ID }
func (t *Template) OrgID() uuid.UUID            { return t.r.OrgID }
func (t *Template) Name() string                { return t.r.Name }
func (t *Template) Description() *string        { return t.r.Description }
func (t *Template) Type() projectmodels.Type    { return t.r.Type }
func (t *Template) Roles() []PackedRole         { return slices.Clone(t.r.Roles) }
func (t *Template) Environments() []Environment { return slices.Clone(t.r.Environments) }
func (t *Template) CreatedAt() time.Time        { return t.r.CreatedAt }
func (t *Template) UpdatedAt() time.Time        { return t.r.UpdatedAt }
func (t *Template) IsDefault() bool             { return t.r.Name == DefaultName && t.r.ID.String() == DefaultID }

// ManagedIdentities is nil when the template stores none.
func (t *Template) ManagedIdentities() []ManagedIdentity { return slices.Clone(t.r.ManagedIdentities) }

// RoleSlugs are the slugs of the template's own roles.
func (t *Template) RoleSlugs() []string {
	slugs := make([]string, 0, len(t.r.Roles))
	for _, r := range t.r.Roles {
		slugs = append(slugs, r.Slug)
	}
	return slugs
}

// Record is the template as stored.
func (t *Template) Record() Record {
	r := t.r
	r.Roles = slices.Clone(r.Roles)
	r.Environments = slices.Clone(r.Environments)
	r.ManagedIdentities = slices.Clone(r.ManagedIdentities)
	return r
}

// AssertRemovableRoles refuses dropping a role still given to a member, counting who holds it.
func (t *Template) AssertRemovableRoles(newSlugs []string, m Members) error {
	for _, role := range t.r.Roles {
		if slices.Contains(newSlugs, role.Slug) {
			continue
		}
		users, groups, identities := 0, 0, 0
		for _, u := range m.Users {
			if slices.Contains(u.Roles, role.Slug) {
				users++
			}
		}
		for _, g := range m.Groups {
			if slices.Contains(g.Roles, role.Slug) {
				groups++
			}
		}
		for _, i := range m.Identities {
			if slices.Contains(i.Roles, role.Slug) {
				identities++
			}
		}
		for _, i := range t.r.ManagedIdentities {
			if slices.Contains(i.Roles, role.Slug) {
				identities++
			}
		}
		var usage []string
		if users > 0 {
			usage = append(usage, plural(users, "user", "users"))
		}
		if groups > 0 {
			usage = append(usage, plural(groups, "group", "groups"))
		}
		if identities > 0 {
			usage = append(usage, plural(identities, "identity", "identities"))
		}
		if len(usage) > 0 {
			return errutil.BadRequest("Cannot remove role %q because it is assigned to %s", role.Slug, strings.Join(usage, ", "))
		}
	}
	return nil
}

func plural(n int, one, many string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, one)
	}
	return fmt.Sprintf("%d %s", n, many)
}

// Change is an update: nil fields are left as they are. Environments are replaced only when non-nil;
// ManagedIdentitiesSet with a nil slice clears them.
type Change struct {
	Name                 *string
	Description          *string
	Roles                []PackedRole
	RolesSet             bool
	Environments         []Environment
	EnvironmentsSet      bool
	ManagedIdentities    []ManagedIdentity
	ManagedIdentitiesSet bool
}

// Apply changes the template and reports whether its row changed.
func (t *Template) Apply(c Change, now time.Time) bool {
	if c.Name == nil && c.Description == nil && !c.RolesSet && !c.EnvironmentsSet && !c.ManagedIdentitiesSet {
		return false
	}
	if c.Name != nil {
		t.r.Name = *c.Name
	}
	if c.Description != nil {
		t.r.Description = new(*c.Description)
	}
	if c.RolesSet && c.Roles != nil {
		t.r.Roles = slices.Clone(c.Roles)
	}
	if c.Environments != nil {
		t.r.Environments = slices.Clone(c.Environments)
	}
	if c.ManagedIdentitiesSet {
		t.r.ManagedIdentities = nil
		if c.ManagedIdentities != nil {
			t.r.ManagedIdentities = slices.Clone(c.ManagedIdentities)
		}
	}
	t.r.UpdatedAt = now
	return true
}
