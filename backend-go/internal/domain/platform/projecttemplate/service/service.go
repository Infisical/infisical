// Package service decides who may list, read, create, change and delete an org's project templates,
// and checks a template's roles, environments and members against the plan and the org.
package service

import (
	"context"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/domain/platform/projecttemplate/models"
	"github.com/infisical/api/internal/domain/platform/projecttemplate/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/limits"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/template"
)

const resourceTemplatesPerOrg = "projectTemplatesPerOrg"

// Org permission actions on the "project-templates" subject.
const (
	ActionRead   = "read"
	ActionCreate = "create"
	ActionEdit   = "edit"
	ActionDelete = "delete"
)

// OrgPermission checks an org permission on the "project-templates" subject in the given org.
type OrgPermission interface {
	AssertProjectTemplates(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action string) error
}

// Plans is the org's license plan and its resource caps.
type Plans interface {
	Plan(ctx context.Context, orgID uuid.UUID) *license.Plan
	Resources(ctx context.Context, orgID uuid.UUID) limits.Limits
}

type Stores struct {
	Templates store.Store
}

type Deps struct {
	Store         store.Store
	Tx            pgtx.Runner[Stores]
	OrgPermission OrgPermission
	Plans         Plans
	// IsBuiltInRole reports a project role slug every project has.
	IsBuiltInRole func(slug string) bool
}

type Service struct {
	logger *slog.Logger
	deps   Deps
	now    func() time.Time
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "project-templates")), deps: *deps, now: time.Now}
}

// View is a template with its members; Members is nil for Infisical's built-in template.
type View struct {
	Template *models.Template
	Members  *models.Members
}

// RoleInput is a role as sent: its permissions packed for storage and the raw JSON for the template check.
type RoleInput struct {
	Role           models.PackedRole
	RawPermissions string
}

type UserInput struct {
	Username string
	Roles    []string
}

type GroupInput struct {
	GroupSlug string
	Roles     []string
}

type IdentityInput struct {
	IdentityID uuid.UUID
	Roles      []string
}

// MembersInput: a kind not Set is kept; Set with a nil slice clears it.
type MembersInput struct {
	UsersSet      bool
	Users         []UserInput
	GroupsSet     bool
	Groups        []GroupInput
	IdentitiesSet bool
	Identities    []IdentityInput
}

type CreateInput struct {
	Name              string
	Description       *string
	Type              projectmodels.Type
	Roles             []RoleInput
	EnvironmentsSet   bool
	Environments      []models.Environment
	Members           MembersInput
	ManagedIdentities []models.ManagedIdentity
}

type UpdateInput struct {
	Name                 *string
	Description          *string
	RolesSet             bool
	Roles                []RoleInput
	EnvironmentsSet      bool
	Environments         []models.Environment
	Members              MembersInput
	ManagedIdentitiesSet bool
	ManagedIdentities    []models.ManagedIdentity
}

func planRefusal(verb string) string {
	return "Failed to " + verb + " project template due to plan restriction. Upgrade plan to access project templates."
}

func notFound(id uuid.UUID) error {
	return errutil.NotFound("Could not find project template with ID %s", id)
}

// AllTypes is every project type in the order the TS ProjectType enum lists them.
var AllTypes = []projectmodels.Type{
	projectmodels.TypeSecretManager, projectmodels.TypeCertificateManager, projectmodels.TypeKMS,
	projectmodels.TypeSecretScanning, projectmodels.TypePAM, projectmodels.TypeAgentVault, projectmodels.TypeIacManagement,
}

// List returns Infisical's default template for each type (or the one asked for), then the org's own.
func (s *Service) List(ctx context.Context, actor *auth.Identity, typ projectmodels.Type) ([]View, error) {
	if err := s.deps.OrgPermission.AssertProjectTemplates(ctx, actor, actor.OrgID, ActionRead); err != nil {
		return nil, err
	}
	stored, err := s.deps.Store.ListByOrg(ctx, actor.OrgID, typ)
	if err != nil {
		return nil, err
	}
	types := AllTypes
	if typ != "" {
		types = []projectmodels.Type{typ}
	}
	views := make([]View, 0, len(types)+len(stored))
	for _, t := range types {
		views = append(views, View{Template: models.Default(actor.OrgID, t, s.now())})
	}
	for _, t := range stored {
		members, err := s.deps.Store.FindMembers(ctx, t.ID(), pgtx.Replica)
		if err != nil {
			return nil, err
		}
		views = append(views, View{Template: t, Members: &members})
	}
	return views, nil
}

func (s *Service) GetByID(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*View, error) {
	t, err := s.deps.Store.FindByID(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, notFound(id)
	}
	if err := s.deps.OrgPermission.AssertProjectTemplates(ctx, actor, t.OrgID(), ActionRead); err != nil {
		return nil, err
	}
	members, err := s.deps.Store.FindMembers(ctx, t.ID(), pgtx.Replica)
	if err != nil {
		return nil, err
	}
	return &View{Template: t, Members: &members}, nil
}

func (s *Service) assertPlan(ctx context.Context, orgID uuid.UUID, verb string) (*license.Plan, error) {
	plan := s.deps.Plans.Plan(ctx, orgID)
	if !plan.Has(license.FeatureProjectTemplates) {
		return nil, errutil.BadRequest("%s", planRefusal(verb))
	}
	return plan, nil
}

func environmentLimit(plan *license.Plan) models.EnvironmentLimit {
	return models.EnvironmentLimit{
		Limit:   plan.Limit(license.LimitEnvironments),
		Exceeds: func(count int) bool { return plan.Exceeds(license.LimitEnvironments, count, 0) },
	}
}

func assertSafeRole(permissions string) error {
	valid, err := template.IsValid(permissions, template.ValidateOptions{
		AllowedExpressions: func(expression string) bool { return strings.Contains(expression, "identity.") },
		AllowedHelpers:     []string{"stripPrefix", "trimSuffix"},
		RejectUnescaped:    true,
	})
	if err != nil || !valid {
		return errutil.BadRequest("Template sanitization failed: Project Template Role")
	}
	return nil
}

func rawPermissions(roles []RoleInput) []string {
	out := make([]string, 0, len(roles))
	for _, r := range roles {
		out = append(out, r.RawPermissions)
	}
	return out
}

func packed(roles []RoleInput) []models.PackedRole {
	out := make([]models.PackedRole, 0, len(roles))
	for _, r := range roles {
		out = append(out, r.Role)
	}
	return out
}

func roleSlugs(roles []RoleInput) []string {
	out := make([]string, 0, len(roles))
	for _, r := range roles {
		out = append(out, r.Role.Slug)
	}
	return out
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*View, error) {
	plan, err := s.assertPlan(ctx, actor.OrgID, "create")
	if err != nil {
		return nil, err
	}
	if err := s.deps.OrgPermission.AssertProjectTemplates(ctx, actor, actor.OrgID, ActionCreate); err != nil {
		return nil, err
	}
	check := models.ContentCheck{Type: in.Type, Creating: true, EnvironmentsSet: in.EnvironmentsSet,
		Environments: in.Environments, RoleTemplates: rawPermissions(in.Roles)}
	if err := models.AssertValidContent(check, environmentLimit(plan), assertSafeRole); err != nil {
		return nil, err
	}
	existing, err := s.deps.Store.FindByName(ctx, actor.OrgID, in.Name)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, errutil.BadRequest("A project template with the name %q already exists.", in.Name)
	}
	members, err := s.resolveMembers(ctx, actor.OrgID, in.Members, roleSlugs(in.Roles))
	if err != nil {
		return nil, err
	}
	if len(in.ManagedIdentities) > 0 {
		if err := models.AssertManagedIdentityNames(in.ManagedIdentities, nil); err != nil {
			return nil, err
		}
	}
	t := models.New(models.NewInput{OrgID: actor.OrgID, Name: in.Name, Description: in.Description, Type: in.Type,
		Roles: packed(in.Roles), EnvironmentsSet: in.EnvironmentsSet, Environments: in.Environments,
		ManagedIdentities: in.ManagedIdentities}, s.now())
	resources := s.deps.Plans.Resources(ctx, actor.OrgID)
	_, capped := resources.Max(resourceTemplatesPerOrg)
	capped = capped && in.Type == projectmodels.TypeSecretManager
	rootOrgID := actor.RootOrgID
	if rootOrgID == uuid.Nil {
		rootOrgID = actor.OrgID
	}
	var created *models.Template
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if capped {
			used, err := st.Templates.CountByTypeInOrgTree(ctx, rootOrgID, projectmodels.TypeSecretManager)
			if err != nil {
				return err
			}
			if err := resources.AssertWithin(limits.Check{Limit: resourceTemplatesPerOrg, Used: used, Describe: func(max int) string {
				return "Your organization and its sub-organizations already have the maximum of " + itoa(max) +
					" Secrets Management project templates. Delete templates you no longer use before creating another."
			}}); err != nil {
				return err
			}
		}
		stored, err := st.Templates.Insert(ctx, t)
		if err != nil {
			return err
		}
		created = stored
		return st.Templates.ReplaceMembers(ctx, stored.ID(), members)
	})
	if err != nil {
		return nil, err
	}
	stored, err := s.deps.Store.FindMembers(ctx, created.ID(), pgtx.Primary)
	if err != nil {
		return nil, err
	}
	return &View{Template: created, Members: &stored}, nil
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, id uuid.UUID, in UpdateInput) (*View, error) {
	plan, err := s.assertPlan(ctx, actor.OrgID, "update")
	if err != nil {
		return nil, err
	}
	// Primary read: Save writes every field back, so a lagging replica would undo a recent change.
	t, err := s.deps.Store.FindByID(ctx, id, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, notFound(id)
	}
	if err := s.deps.OrgPermission.AssertProjectTemplates(ctx, actor, t.OrgID(), ActionEdit); err != nil {
		return nil, err
	}
	check := models.ContentCheck{Type: t.Type(), EnvironmentsSet: in.EnvironmentsSet, Environments: in.Environments}
	if in.RolesSet {
		check.RoleTemplates = rawPermissions(in.Roles)
	}
	if err := models.AssertValidContent(check, environmentLimit(plan), assertSafeRole); err != nil {
		return nil, err
	}
	if in.RolesSet {
		current, err := s.deps.Store.FindMembers(ctx, id, pgtx.Replica)
		if err != nil {
			return nil, err
		}
		if err := t.AssertRemovableRoles(roleSlugs(in.Roles), current); err != nil {
			return nil, err
		}
	}
	slugs := t.RoleSlugs()
	if in.RolesSet {
		slugs = roleSlugs(in.Roles)
	}
	members, err := s.resolveMembers(ctx, t.OrgID(), in.Members, slugs)
	if err != nil {
		return nil, err
	}
	if in.ManagedIdentitiesSet && in.ManagedIdentities != nil {
		var existing []string
		for _, i := range t.ManagedIdentities() {
			existing = append(existing, i.Name)
		}
		if err := models.AssertManagedIdentityNames(in.ManagedIdentities, existing); err != nil {
			return nil, err
		}
	}
	if in.Name != nil && *in.Name != "" && *in.Name != t.Name() {
		taken, err := s.deps.Store.FindByName(ctx, t.OrgID(), *in.Name)
		if err != nil {
			return nil, err
		}
		if taken != nil {
			return nil, errutil.BadRequest("A project template with the name %q already exists.", *in.Name)
		}
	}
	change := models.Change{Name: in.Name, Description: in.Description, RolesSet: in.RolesSet, Roles: packed(in.Roles),
		EnvironmentsSet: in.EnvironmentsSet, Environments: in.Environments,
		ManagedIdentitiesSet: in.ManagedIdentitiesSet, ManagedIdentities: in.ManagedIdentities}
	rowChanged := t.Apply(change, s.now())
	updated := t
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if rowChanged {
			saved, err := st.Templates.Save(ctx, t)
			if err != nil {
				return err
			}
			updated = saved
		}
		return st.Templates.ReplaceMembers(ctx, id, members)
	})
	if err != nil {
		return nil, err
	}
	stored, err := s.deps.Store.FindMembers(ctx, id, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	return &View{Template: updated, Members: &stored}, nil
}

// Delete removes a template and returns it as it was.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*View, error) {
	t, err := s.deps.Store.FindByID(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, notFound(id)
	}
	if err := s.deps.OrgPermission.AssertProjectTemplates(ctx, actor, t.OrgID(), ActionDelete); err != nil {
		return nil, err
	}
	members, err := s.deps.Store.FindMembers(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.DeleteByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, notFound(id)
	}
	return &View{Template: deleted, Members: &members}, nil
}

// resolveMembers refuses anyone outside the org and roles the template lacks.
func (s *Service) resolveMembers(ctx context.Context, orgID uuid.UUID, in MembersInput, templateRoles []string) (models.MemberWrites, error) {
	var w models.MemberWrites
	if in.UsersSet && in.Users != nil {
		names := make([]string, 0, len(in.Users))
		for _, u := range in.Users {
			names = append(names, u.Username)
		}
		found, err := s.deps.Store.FindOrgUserMemberships(ctx, orgID, names)
		if err != nil {
			return w, err
		}
		byName := map[string]models.UserMember{}
		for _, f := range found {
			byName[strings.ToLower(f.Username)] = f
		}
		var invalid []string
		for _, u := range in.Users {
			if _, ok := byName[strings.ToLower(u.Username)]; !ok {
				invalid = append(invalid, u.Username)
			}
		}
		if len(invalid) > 0 {
			return w, errutil.BadRequest("The following users are not members of this organization: %s", strings.Join(invalid, ", "))
		}
		labels := make([]models.MemberRoles, 0, len(in.Users))
		for _, u := range in.Users {
			labels = append(labels, models.MemberRoles{Label: u.Username, Roles: u.Roles})
		}
		if err := models.AssertMemberRoles(labels, "User", templateRoles, s.deps.IsBuiltInRole); err != nil {
			return w, err
		}
		w.Users = []models.UserMember{}
		for _, u := range in.Users {
			w.Users = append(w.Users, models.UserMember{MembershipID: byName[strings.ToLower(u.Username)].MembershipID, Roles: u.Roles})
		}
	} else if in.UsersSet {
		w.Users = []models.UserMember{}
	}

	if in.GroupsSet && in.Groups != nil {
		slugs := make([]string, 0, len(in.Groups))
		for _, g := range in.Groups {
			slugs = append(slugs, strings.ToLower(g.GroupSlug))
		}
		found, err := s.deps.Store.FindOrgGroups(ctx, orgID, slugs)
		if err != nil {
			return w, err
		}
		bySlug := map[string]uuid.UUID{}
		for _, f := range found {
			bySlug[strings.ToLower(f.GroupSlug)] = f.GroupID
		}
		var invalid []string
		for _, g := range in.Groups {
			if _, ok := bySlug[strings.ToLower(g.GroupSlug)]; !ok {
				invalid = append(invalid, g.GroupSlug)
			}
		}
		if len(invalid) > 0 {
			return w, errutil.BadRequest("The following groups do not exist in this organization: %s", strings.Join(invalid, ", "))
		}
		labels := make([]models.MemberRoles, 0, len(in.Groups))
		for _, g := range in.Groups {
			labels = append(labels, models.MemberRoles{Label: g.GroupSlug, Roles: g.Roles})
		}
		if err := models.AssertMemberRoles(labels, "Group", templateRoles, s.deps.IsBuiltInRole); err != nil {
			return w, err
		}
		w.Groups = []models.GroupMember{}
		for _, g := range in.Groups {
			w.Groups = append(w.Groups, models.GroupMember{GroupID: bySlug[strings.ToLower(g.GroupSlug)], Roles: g.Roles})
		}
	} else if in.GroupsSet {
		w.Groups = []models.GroupMember{}
	}

	if in.IdentitiesSet && in.Identities != nil {
		ids := make([]uuid.UUID, 0, len(in.Identities))
		for _, i := range in.Identities {
			ids = append(ids, i.IdentityID)
		}
		found, err := s.deps.Store.FindOrgIdentities(ctx, orgID, ids)
		if err != nil {
			return w, err
		}
		var invalid []string
		for _, i := range in.Identities {
			if !slices.Contains(found, i.IdentityID) {
				invalid = append(invalid, i.IdentityID.String())
			}
		}
		if len(invalid) > 0 {
			return w, errutil.BadRequest("The following identities do not exist in this organization: %s", strings.Join(invalid, ", "))
		}
		labels := make([]models.MemberRoles, 0, len(in.Identities))
		for _, i := range in.Identities {
			labels = append(labels, models.MemberRoles{Label: i.IdentityID.String(), Roles: i.Roles})
		}
		if err := models.AssertMemberRoles(labels, "Identity", templateRoles, s.deps.IsBuiltInRole); err != nil {
			return w, err
		}
		w.Identities = []models.IdentityMember{}
		for _, i := range in.Identities {
			w.Identities = append(w.Identities, models.IdentityMember{IdentityID: i.IdentityID, Roles: i.Roles})
		}
	} else if in.IdentitiesSet {
		w.Identities = []models.IdentityMember{}
	}
	return w, nil
}

func itoa(n int) string { return strconv.Itoa(n) }
