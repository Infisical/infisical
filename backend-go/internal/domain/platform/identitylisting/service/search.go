package service

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identitylisting/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/searchresource"
)

const (
	projectIdentityRead    = "read"
	projectIdentitySubject = "identity"
)

// ProjectAccess answers which projects a search may read identities in.
type ProjectAccess interface {
	OrgProjectIDs(ctx context.Context, orgID uuid.UUID) ([]string, error)
	ReachableProjectIDs(ctx context.Context, actor *auth.Identity) ([]string, error)
	// ProjectRules is the actor's permission at a project; an error means the actor has none there.
	ProjectRules(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error)
}

var scopedRoleColumns = []searchresource.RoleColumn{searchresource.RoleColumnCustomRoleName,
	searchresource.RoleColumnCustomRoleSlug, searchresource.RoleColumnRole}

type searchAccess struct {
	org, project bool
	projectIDs   []string
	// conditional holds the rules of projects whose Read(Identity) rules carry conditions; only their
	// rows need a per-row check.
	conditional map[string]*casl.Ability
}

// visible keeps org rows and the project rows the actor may read. Org-level identity rules take no
// conditions, and a project without conditional rules was admitted by the broad check already.
func (a searchAccess) visible(c candidate) bool {
	if c.membership.Scope != models.ScopeProject {
		return true
	}
	if c.membership.ProjectID == nil {
		return false
	}
	rules, ok := a.conditional[*c.membership.ProjectID]
	if !ok {
		return true
	}
	return rules.Can(projectIdentityRead, projectIdentitySubject, map[string]any{"identityId": c.identity.ID.String()})
}

// resolveSearchAccess: an org admin who can reach every project reads them all without a per-project
// check; anyone else gets the projects they are in whose permission allows reading identities.
func (s *Service) resolveSearchAccess(ctx context.Context, actor *auth.Identity, scopes []models.Scope) (searchAccess, error) {
	access := searchAccess{org: slices.Contains(scopes, models.ScopeOrganization),
		project: slices.Contains(scopes, models.ScopeProject), conditional: map[string]*casl.Ability{}}
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return access, err
	}
	canReadOrg := permission.Can(orgpermission.IdentityActionRead, orgpermission.SubjectIdentity, nil)
	access.org = access.org && canReadOrg
	if !access.project {
		return access, nil
	}
	if canReadOrg && permission.Can(orgpermission.AdminConsoleActionAccessAllProjects, orgpermission.SubjectAdminConsole, nil) {
		if access.projectIDs, err = s.deps.Access.OrgProjectIDs(ctx, actor.OrgID); err != nil {
			return access, err
		}
	} else {
		candidates, err := s.deps.Access.ReachableProjectIDs(ctx, actor)
		if err != nil {
			return access, err
		}
		for _, projectID := range candidates {
			rules, err := s.deps.Access.ProjectRules(ctx, actor, projectID)
			if err != nil || !rules.Can(projectIdentityRead, projectIdentitySubject, nil) {
				continue
			}
			access.projectIDs = append(access.projectIDs, projectID)
			if slices.ContainsFunc(rules.RulesFor(projectIdentityRead, projectIdentitySubject), func(r casl.Rule) bool { return r.Conditions != nil }) {
				access.conditional[projectID] = rules
			}
		}
	}
	access.project = len(access.projectIDs) > 0
	return access, nil
}

// scopedMatches is the org rows of identities no project owns and the project rows of project-owned ones.
func (s *Service) scopedMatches(ctx context.Context, actor *auth.Identity, access searchAccess, filter searchresource.Filter) ([]candidate, error) {
	search, err := searchresource.CompileMembershipSearch(filter, scopedRoleColumns)
	if err != nil {
		return nil, err
	}
	if !access.org && !access.project {
		return nil, nil
	}
	var projectIDs []string
	if access.project {
		projectIDs = access.projectIDs
	}
	all, err := s.load(ctx, models.ScopeQuery{OrgID: actor.OrgID, IncludeOrg: access.org, ProjectIDs: projectIDs}, loadOptions{})
	if err != nil {
		return nil, err
	}
	inScope := make([]candidate, 0, len(all))
	for _, c := range all {
		if (c.membership.Scope == models.ScopeOrganization) == (c.identity.ProjectID == nil) {
			inScope = append(inScope, c)
		}
	}
	matches, err := matching(inScope, search)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(matches, func(c candidate) bool { return !access.visible(c) }), nil
}

// ScopedMembership is the v2 shape: a row at the org or a project, with every role it holds.
type ScopedMembership struct {
	Membership models.Membership
	Identity   models.Identity
	Methods    []string
	Locked     []string
	Project    *projectmodels.Project
	LastLogin  *models.Login
}

type loginKey struct{ identityID, orgID uuid.UUID }

// ownerLogins: a login stamps only the identity's org row in the org that owns it, so a row without
// one shows that row's.
func (s *Service) ownerLogins(ctx context.Context, orgID uuid.UUID, rows []candidate) (map[loginKey]models.Login, error) {
	var missing []candidate
	for _, c := range rows {
		if (c.membership.LastLoginTime == nil || c.membership.LastLoginAuthMethod == nil) &&
			(c.membership.Scope != models.ScopeOrganization || c.identity.OrgID != orgID) {
			missing = append(missing, c)
		}
	}
	out := map[loginKey]models.Login{}
	if len(missing) == 0 {
		return out, nil
	}
	var orgIDs []uuid.UUID
	for _, c := range missing {
		if !slices.Contains(orgIDs, c.identity.OrgID) {
			orgIDs = append(orgIDs, c.identity.OrgID)
		}
	}
	logins, err := s.deps.Store.ListOrgLogins(ctx, orgIDs, identityIDs(missing))
	if err != nil {
		return nil, err
	}
	for _, l := range logins {
		out[loginKey{l.IdentityID, l.OrgID}] = l
	}
	return out, nil
}

// SearchScoped is the v2 search over the org's rows and the readable projects' rows.
func (s *Service) SearchScoped(ctx context.Context, actor *auth.Identity, scopes []models.Scope, filter searchresource.Filter, page Page) ([]ScopedMembership, int, error) {
	access, err := s.resolveSearchAccess(ctx, actor, scopes)
	if err != nil {
		return nil, 0, err
	}
	if !access.org && !access.project {
		return []ScopedMembership{}, 0, nil
	}
	matches, err := s.scopedMatches(ctx, actor, access, filter)
	if err != nil {
		return nil, 0, err
	}
	var logins map[loginKey]models.Login
	var key func(candidate) *string
	switch page.OrderBy {
	case OrderByRole:
		key = func(c candidate) *string { return searchresource.RoleSortKey(c.passing) }
	case OrderByLastLogin:
		if logins, err = s.ownerLogins(ctx, actor.OrgID, matches); err != nil {
			return nil, 0, err
		}
		key = func(c candidate) *string {
			at := c.membership.LastLoginTime
			if at == nil {
				if l, ok := logins[loginKey{c.identity.ID, c.identity.OrgID}]; ok {
					at = &l.Time
				}
			}
			if at == nil {
				return nil
			}
			k := fmt.Sprintf("%020d", at.UnixMilli())
			return &k
		}
	default:
		key = func(c candidate) *string {
			name := strings.ToLower(c.identity.Name)
			return &name
		}
	}
	paged := searchresource.Page(sorted(matches, key, page.Descending), page.Limit, page.Offset)
	ids := identityIDs(paged)
	methods, err := s.deps.Identities.AuthMethods(ctx, ids)
	if err != nil {
		return nil, 0, err
	}
	locked, err := s.deps.Identities.LockedAuthMethods(ctx, ids)
	if err != nil {
		return nil, 0, err
	}
	var projectIDs []string
	for _, c := range paged {
		if c.membership.ProjectID != nil && !slices.Contains(projectIDs, *c.membership.ProjectID) {
			projectIDs = append(projectIDs, *c.membership.ProjectID)
		}
	}
	projects := map[string]*projectmodels.Project{}
	if len(projectIDs) > 0 {
		found, err := s.deps.Projects.ListByIDs(ctx, projectIDs, []uuid.UUID{actor.OrgID})
		if err != nil {
			return nil, 0, err
		}
		for _, p := range found {
			projects[p.ID()] = p
		}
	}
	if logins == nil {
		if logins, err = s.ownerLogins(ctx, actor.OrgID, paged); err != nil {
			return nil, 0, err
		}
	}
	out := make([]ScopedMembership, 0, len(paged))
	for _, c := range paged {
		doc := ScopedMembership{Membership: c.membership, Identity: c.identity, Methods: methods[c.identity.ID],
			Locked: locked[c.identity.ID]}
		if c.membership.ProjectID != nil {
			doc.Project = projects[*c.membership.ProjectID]
		}
		if l, ok := logins[loginKey{c.identity.ID, c.identity.OrgID}]; ok {
			doc.LastLogin = &l
		}
		out = append(out, doc)
	}
	return out, len(matches), nil
}

// Counts holds a count for each requested scope, zero where the actor reads none.
type Counts struct{ Organization, Project *int }

func (s *Service) CountScoped(ctx context.Context, actor *auth.Identity, scopes []models.Scope, filter searchresource.Filter) (Counts, error) {
	var counts Counts
	zero := func() *int { n := 0; return &n }
	if slices.Contains(scopes, models.ScopeOrganization) {
		counts.Organization = zero()
	}
	if slices.Contains(scopes, models.ScopeProject) {
		counts.Project = zero()
	}
	access, err := s.resolveSearchAccess(ctx, actor, scopes)
	if err != nil || (!access.org && !access.project) {
		return counts, err
	}
	matches, err := s.scopedMatches(ctx, actor, access, filter)
	if err != nil {
		return counts, err
	}
	for _, c := range matches {
		switch c.membership.Scope {
		case models.ScopeOrganization:
			if counts.Organization != nil {
				*counts.Organization++
			}
		case models.ScopeProject:
			if counts.Project != nil {
				*counts.Project++
			}
		}
	}
	return counts, nil
}
