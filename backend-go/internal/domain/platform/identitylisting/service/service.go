// Package service is the org's identity listings: Access Control's identity memberships with their
// roles and Machine Identities' identity facts, filtered, sorted, counted and paged in memory. No one
// domain owns both the name and the membership, so no sort or page is pushed into SQL across them.
// Memberships without a role are left out before paging, except in the v1 count and the project list.
package service

import (
	"context"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identitylisting/models"
	"github.com/infisical/api/internal/domain/platform/identitylisting/store"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/searchresource"
)

type Identities interface {
	Facts(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]models.Identity, error)
	AuthMethods(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID][]string, error)
	Metadata(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID][]models.Metadata, error)
	LockedAuthMethods(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID][]string, error)
}

type Projects interface {
	ListByIDs(ctx context.Context, projectIDs []string, orgIDs []uuid.UUID) ([]*projectmodels.Project, error)
}

type Permissions interface {
	GetOrgPermission(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error)
}

type OrgMembers interface {
	HasEffectiveOrgMembership(ctx context.Context, identityID, orgID uuid.UUID) (bool, error)
}

type Deps struct {
	Store       store.Store
	Identities  Identities
	Projects    Projects
	Permissions Permissions
	OrgMembers  OrgMembers
	Access      ProjectAccess
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

type OrderBy string

const (
	OrderByName      OrderBy = "name"
	OrderByRole      OrderBy = "role"
	OrderByLastLogin OrderBy = "lastLogin"
)

// Page is a listing's window and order. A zero Limit lists every row.
type Page struct {
	Limit, Offset int
	OrderBy       OrderBy
	Descending    bool
}

// OrgMembership is the v1 shape: an org row with the first role it was assigned.
type OrgMembership struct {
	Membership models.Membership
	Role       models.Role
	Identity   models.Identity
	Methods    []string
	Metadata   []models.Metadata
	Locked     []string
}

type candidate struct {
	membership models.Membership
	identity   models.Identity
	passing    []searchresource.RoleKey
}

func (c candidate) id() string { return c.membership.ID.String() }

func roleKeys(roles []models.Role) []searchresource.RoleKey {
	keys := make([]searchresource.RoleKey, 0, len(roles))
	for _, r := range roles {
		keys = append(keys, searchresource.RoleKey{Role: r.Role, CustomRoleSlug: r.CustomRoleSlug, CustomRoleName: r.CustomRoleName})
	}
	return keys
}

func notFound(identityID string) error {
	return errutil.NotFound("Failed to find identity with id %s", identityID)
}

func assertReadIdentities(p *orgpermission.Permission) error {
	return p.Assert(orgpermission.IdentityActionRead, orgpermission.SubjectIdentity, nil)
}

type loadOptions struct {
	nameContains    string
	includeRoleless bool
}

func (s *Service) load(ctx context.Context, q models.ScopeQuery, opts loadOptions) ([]candidate, error) {
	memberships, err := s.deps.Store.ListScopeMemberships(ctx, q)
	if err != nil || len(memberships) == 0 {
		return nil, err
	}
	ids := make([]uuid.UUID, 0, len(memberships))
	seen := make(map[uuid.UUID]bool, len(memberships))
	for _, m := range memberships {
		if !seen[m.IdentityID] {
			seen[m.IdentityID] = true
			ids = append(ids, m.IdentityID)
		}
	}
	facts, err := s.deps.Identities.Facts(ctx, ids)
	if err != nil {
		return nil, err
	}
	needle := strings.ToLower(opts.nameContains)
	out := make([]candidate, 0, len(memberships))
	for _, m := range memberships {
		identity, ok := facts[m.IdentityID]
		if !ok || (!opts.includeRoleless && len(m.Roles) == 0) {
			continue
		}
		if needle != "" && !strings.Contains(strings.ToLower(identity.Name), needle) {
			continue
		}
		out = append(out, candidate{membership: m, identity: identity, passing: roleKeys(m.Roles)})
	}
	return out, nil
}

func identityIDs(rows []candidate) []uuid.UUID {
	seen := map[uuid.UUID]bool{}
	ids := make([]uuid.UUID, 0, len(rows))
	for _, c := range rows {
		if !seen[c.identity.ID] {
			seen[c.identity.ID] = true
			ids = append(ids, c.identity.ID)
		}
	}
	return ids
}

func orgOwned(rows []candidate) []candidate {
	out := rows[:0:0]
	for _, c := range rows {
		if c.identity.ProjectID == nil {
			out = append(out, c)
		}
	}
	return out
}

func byName(c candidate) *string { return &c.identity.Name }

func sorted(rows []candidate, key func(candidate) *string, descending bool) []candidate {
	return searchresource.SortByKey(rows, candidate.id, key, descending)
}

func (s *Service) toOrgMemberships(ctx context.Context, page []candidate, withTLSCert, withLockouts bool) ([]OrgMembership, error) {
	ids := identityIDs(page)
	methods, err := s.deps.Identities.AuthMethods(ctx, ids)
	if err != nil {
		return nil, err
	}
	metadata, err := s.deps.Identities.Metadata(ctx, ids)
	if err != nil {
		return nil, err
	}
	var locked map[uuid.UUID][]string
	if withLockouts {
		if locked, err = s.deps.Identities.LockedAuthMethods(ctx, ids); err != nil {
			return nil, err
		}
	}
	out := make([]OrgMembership, 0, len(page))
	for _, c := range page {
		if len(c.membership.Roles) == 0 {
			continue
		}
		identityMethods := methods[c.identity.ID]
		if !withTLSCert {
			identityMethods = withoutTLSCert(identityMethods)
		}
		out = append(out, OrgMembership{Membership: c.membership, Role: c.membership.Roles[0], Identity: c.identity,
			Methods: identityMethods, Metadata: metadata[c.identity.ID], Locked: locked[c.identity.ID]})
	}
	return out, nil
}

func withoutTLSCert(methods []string) []string {
	out := make([]string, 0, len(methods))
	for _, m := range methods {
		if m != string(auth.IdentityAuthMethodTLSCert) {
			out = append(out, m)
		}
	}
	return out
}

// GetOrgMembership reads an identity's org row; a missing one is reported before the permission check.
func (s *Service) GetOrgMembership(ctx context.Context, actor *auth.Identity, identityID string) (*OrgMembership, error) {
	id, err := uuid.Parse(identityID)
	if err != nil {
		return nil, notFound(identityID)
	}
	found, err := s.load(ctx, models.ScopeQuery{OrgID: actor.OrgID, IncludeOrg: true, IdentityID: &id}, loadOptions{})
	if err != nil {
		return nil, err
	}
	found = orgOwned(found)
	if len(found) == 0 {
		return nil, notFound(identityID)
	}
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, found[0].membership.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return nil, err
	}
	if err := assertReadIdentities(permission); err != nil {
		return nil, err
	}
	docs, err := s.toOrgMemberships(ctx, found[:1], true, true)
	if err != nil || len(docs) == 0 {
		return nil, err
	}
	return &docs[0], nil
}

// ListOrgMemberships is the org's identities no project owns, by name; the total also counts
// project-owned identities and memberships without a role, as it always has.
func (s *Service) ListOrgMemberships(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, search string, page Page) ([]OrgMembership, int, error) {
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeAny)
	if err != nil {
		return nil, 0, err
	}
	if err := assertReadIdentities(permission); err != nil {
		return nil, 0, err
	}
	all, err := s.load(ctx, models.ScopeQuery{OrgID: orgID, IncludeOrg: true}, loadOptions{nameContains: search, includeRoleless: true})
	if err != nil {
		return nil, 0, err
	}
	listed := make([]candidate, 0, len(all))
	for _, c := range orgOwned(all) {
		if len(c.membership.Roles) > 0 {
			listed = append(listed, c)
		}
	}
	rows := searchresource.Page(sorted(listed, byName, page.Descending), page.Limit, page.Offset)
	docs, err := s.toOrgMemberships(ctx, rows, true, false)
	if err != nil {
		return nil, 0, err
	}
	return docs, len(all), nil
}

var slugRoleColumns = []searchresource.RoleColumn{searchresource.RoleColumnCustomRoleSlug, searchresource.RoleColumnRole}

func matching(rows []candidate, search *searchresource.MembershipSearch) ([]candidate, error) {
	out := make([]candidate, 0, len(rows))
	for _, c := range rows {
		passing, ok, err := search.PassingRoles(c.identity.Name, c.passing)
		if err != nil {
			return nil, err
		}
		if ok {
			c.passing = passing
			out = append(out, c)
		}
	}
	return out, nil
}

// SearchOrgMemberships is the v1 search over the org's identities no project owns. A role term
// matches a role's slug or built-in name.
func (s *Service) SearchOrgMemberships(ctx context.Context, actor *auth.Identity, filter searchresource.Filter, page Page) ([]OrgMembership, int, error) {
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return nil, 0, err
	}
	if err := assertReadIdentities(permission); err != nil {
		return nil, 0, err
	}
	search, err := searchresource.CompileMembershipSearch(filter, slugRoleColumns)
	if err != nil {
		return nil, 0, err
	}
	all, err := s.load(ctx, models.ScopeQuery{OrgID: actor.OrgID, IncludeOrg: true}, loadOptions{})
	if err != nil {
		return nil, 0, err
	}
	matches, err := matching(orgOwned(all), search)
	if err != nil {
		return nil, 0, err
	}
	key := byName
	if page.OrderBy == OrderByRole {
		key = func(c candidate) *string { return searchresource.RoleSortKey(c.passing) }
	}
	rows := searchresource.Page(sorted(matches, key, page.Descending), page.Limit, page.Offset)
	docs, err := s.toOrgMemberships(ctx, rows, false, true)
	if err != nil {
		return nil, 0, err
	}
	return docs, len(matches), nil
}

// ProjectMembership is an identity's row at one of the org's live projects.
type ProjectMembership struct {
	Membership models.Membership
	Identity   models.Identity
	Methods    []string
	Project    *projectmodels.Project
}

type ProjectMembershipFilter struct {
	Search             string
	ExcludeProjectType *string
}

// ListProjectMemberships lists the identity's project rows by project name. An identity with no
// effective org membership in the actor's org is reported before the permission check.
func (s *Service) ListProjectMemberships(ctx context.Context, actor *auth.Identity, identityID string, filter ProjectMembershipFilter, page Page) ([]ProjectMembership, int, error) {
	id, err := uuid.Parse(identityID)
	if err != nil {
		return nil, 0, notFound(identityID)
	}
	member, err := s.deps.OrgMembers.HasEffectiveOrgMembership(ctx, id, actor.OrgID)
	if err != nil {
		return nil, 0, err
	}
	if !member {
		return nil, 0, notFound(identityID)
	}
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return nil, 0, err
	}
	if err := assertReadIdentities(permission); err != nil {
		return nil, 0, err
	}
	rows, err := s.load(ctx, models.ScopeQuery{OrgID: actor.OrgID, AllProjects: true, IdentityID: &id}, loadOptions{includeRoleless: true})
	if err != nil {
		return nil, 0, err
	}
	projectIDs := make([]string, 0, len(rows))
	for _, c := range rows {
		projectIDs = append(projectIDs, *c.membership.ProjectID)
	}
	projects := map[string]*projectmodels.Project{}
	if len(projectIDs) > 0 {
		found, err := s.deps.Projects.ListByIDs(ctx, projectIDs, []uuid.UUID{actor.OrgID})
		if err != nil {
			return nil, 0, err
		}
		needle := strings.ToLower(filter.Search)
		for _, p := range found {
			if needle != "" && !strings.Contains(strings.ToLower(p.Name()), needle) {
				continue
			}
			if filter.ExcludeProjectType != nil && string(p.Type()) == *filter.ExcludeProjectType {
				continue
			}
			projects[p.ID()] = p
		}
	}
	matches := make([]candidate, 0, len(rows))
	for _, c := range rows {
		if _, ok := projects[*c.membership.ProjectID]; ok {
			matches = append(matches, c)
		}
	}
	byProject := func(c candidate) *string {
		name := strings.ToLower(projects[*c.membership.ProjectID].Name())
		return &name
	}
	paged := searchresource.Page(sorted(matches, byProject, page.Descending), page.Limit, page.Offset)
	methods, err := s.deps.Identities.AuthMethods(ctx, identityIDs(paged))
	if err != nil {
		return nil, 0, err
	}
	out := make([]ProjectMembership, 0, len(paged))
	for _, c := range paged {
		out = append(out, ProjectMembership{Membership: c.membership, Identity: c.identity,
			Methods: methods[c.identity.ID], Project: projects[*c.membership.ProjectID]})
	}
	return out, len(matches), nil
}
