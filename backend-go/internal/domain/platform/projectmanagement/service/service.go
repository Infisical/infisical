// Package service is the project admin plane's read side: listing, fetching and searching
// projects, and listing the ones scheduled for deletion.
// Spec: backend/src/domains/platform/project-management/ce/services/projects/service.ts.
//
// It decides who may see a project and leaves the rows to Projects Core. Environments belong to
// Secrets and memberships to Access Control; both are read through the interfaces in Deps.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Projects is what this service reads from Projects Core.
type Projects interface {
	FindProject(ctx context.Context, projectID string) (*models.Project, error)
	FindProjectBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*models.Project, error)
	ListProjectsByIDs(ctx context.Context, projectIDs []string, orgIDs []uuid.UUID) ([]*models.Project, error)
	SearchProjects(ctx context.Context, search models.Search) ([]models.SearchHit, int, error)
	ListDeletedProjects(ctx context.Context, orgID uuid.UUID, projectType models.Type) ([]models.DeletedProject, error)
}

// OrgPermission answers what the actor may do in its organization.
type OrgPermission interface {
	// AssertMember refuses an actor with no membership in its organization.
	AssertMember(ctx context.Context, actor *auth.Identity) error
	// AssertAccessAllProjects is the admin-console permission that reaches projects the actor
	// is not a member of.
	AssertAccessAllProjects(ctx context.Context, actor *auth.Identity) error
}

// ProjectAccess refuses an actor that cannot reach the project: another org's project, a
// non-member, or a service token scoped elsewhere.
type ProjectAccess interface {
	AssertProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) error
}

// ReachablePage asks for the projects a member is in, directly or through a group. A nil Limit
// returns every project from Offset on.
type ReachablePage struct {
	Member models.Member
	OrgIDs []uuid.UUID
	Type   models.Type
	Limit  *int
	Offset int
}

type Memberships interface {
	// PageReachableProjects orders by lower(name), then id; totalCount ignores the page.
	PageReachableProjects(ctx context.Context, page ReachablePage) (projectIDs []string, totalCount int, err error)
	// ActiveSubOrgIDs returns the sub-organizations of orgID the user is active in. It is empty
	// unless the user holds a membership of their own in orgID and orgID is a root organization.
	ActiveSubOrgIDs(ctx context.Context, userID, orgID uuid.UUID) ([]uuid.UUID, error)
}

// Environment is a live environment as project listings show it.
type Environment struct {
	ID   uuid.UUID
	Name string
	Slug string
}

// DeletedEnvironment is an environment scheduled for deletion.
type DeletedEnvironment struct {
	ID            uuid.UUID
	Name          string
	Slug          string
	DeleteAfter   time.Time
	SoftDeletedAt time.Time
	DeletedBy     *models.DeletedByView
}

type Environments interface {
	// FindLive returns each project's live environments by position.
	FindLive(ctx context.Context, projectIDs []string) (map[string][]Environment, error)
	FindDeleted(ctx context.Context, projectID string) ([]DeletedEnvironment, error)
}

type Deps struct {
	RoleRoutes         *RoleRouteDeps
	Encryption         EncryptionDeps
	IdentityMembers    *IdentityMemberDeps
	OrgAdmin           *OrgAdminDeps
	ListingRoles       ListingRoles
	ProjectPermissions ProjectPermissions
	AssumedActors      AssumedActors
	Writes             *WriteDeps
	Projects           Projects
	OrgPermission      OrgPermission
	ProjectAccess      ProjectAccess
	Memberships        Memberships
	Environments       Environments
	ProjectUsers       ProjectUsers
	BlindIndex         SecretBlindIndex
	ServiceTokens      ServiceTokens
	Integrations       Integrations
	FolderTree         FolderTree
}

type Service struct {
	logger *slog.Logger
	deps   Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "project-management")), deps: *deps}
}

// ProjectDetails is a project with its environments.
type ProjectDetails struct {
	Roles               []ListedRole
	Project             *models.Project
	Environments        []Environment
	DeletedEnvironments []DeletedEnvironment
}

// memberOf is who a listing is computed for: an identity, or the user any other actor acts for.
func memberOf(actor *auth.Identity) models.Member {
	return models.Member{IsUser: actor.Actor != auth.ActorTypeIdentity, ID: actor.ActorID}
}

type ListInput struct {
	Type   models.Type
	Limit  *int
	Offset int
	// IncludeRoles asks for every project's roles, for org admins inviting users.
	IncludeRoles bool
}

// ListProjects returns the projects the actor is in, directly or through a group, in its org.
func (s *Service) ListProjects(ctx context.Context, actor *auth.Identity, in ListInput) ([]ProjectDetails, int, error) {
	projectIDs, totalCount, err := s.deps.Memberships.PageReachableProjects(ctx, ReachablePage{
		Member: memberOf(actor), OrgIDs: []uuid.UUID{actor.OrgID}, Type: in.Type, Limit: in.Limit, Offset: in.Offset,
	})
	if err != nil {
		return nil, 0, err
	}
	found, err := s.deps.Projects.ListProjectsByIDs(ctx, projectIDs, []uuid.UUID{actor.OrgID})
	if err != nil {
		return nil, 0, err
	}
	ids := make([]string, len(found))
	for i, project := range found {
		ids[i] = project.ID()
	}
	environments, err := s.deps.Environments.FindLive(ctx, ids)
	if err != nil {
		return nil, 0, err
	}
	listed := make([]ProjectDetails, len(found))
	for i, project := range found {
		listed[i] = ProjectDetails{Project: project, Environments: nonNil(environments[project.ID()]), DeletedEnvironments: []DeletedEnvironment{}}
	}
	if in.IncludeRoles {
		if err := s.includeRoles(ctx, actor, listed, ids); err != nil {
			return nil, 0, err
		}
	}
	return listed, totalCount, nil
}

func nonNil(environments []Environment) []Environment {
	if environments == nil {
		return []Environment{}
	}
	return environments
}

// GetProject looks the project up before checking access, so a missing project is a 404 for
// anyone.
func (s *Service) GetProject(ctx context.Context, actor *auth.Identity, projectID string) (*ProjectDetails, error) {
	project, err := s.deps.Projects.FindProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	return s.details(ctx, actor, project)
}

// GetProjectBySlug resolves the slug in the actor's organization.
func (s *Service) GetProjectBySlug(ctx context.Context, actor *auth.Identity, slug string) (*ProjectDetails, error) {
	project, err := s.deps.Projects.FindProjectBySlug(ctx, actor.OrgID, slug)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.NotFound("Project with slug '%s' not found", slug)
	}
	return s.details(ctx, actor, project)
}

func (s *Service) details(ctx context.Context, actor *auth.Identity, project *models.Project) (*ProjectDetails, error) {
	if err := s.deps.ProjectAccess.AssertProjectAccess(ctx, actor, project.ID()); err != nil {
		return nil, err
	}
	live, err := s.deps.Environments.FindLive(ctx, []string{project.ID()})
	if err != nil {
		return nil, err
	}
	deleted, err := s.deps.Environments.FindDeleted(ctx, project.ID())
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		deleted = []DeletedEnvironment{}
	}
	return &ProjectDetails{Project: project, Environments: nonNil(live[project.ID()]), DeletedEnvironments: deleted}, nil
}

type SearchInput struct {
	Name       string
	Type       models.Type
	ProjectIDs []string
	SortBy     models.SearchSort
	Descending bool
	Limit      int
	Offset     int
}

// SearchProjects returns every live project of the org, member or not: any member of the org
// may search it.
func (s *Service) SearchProjects(ctx context.Context, actor *auth.Identity, in SearchInput) ([]models.SearchHit, int, error) {
	if err := s.deps.OrgPermission.AssertMember(ctx, actor); err != nil {
		return nil, 0, err
	}
	return s.deps.Projects.SearchProjects(ctx, models.Search{
		OrgID: actor.OrgID, Member: memberOf(actor), Name: in.Name, Type: in.Type, ProjectIDs: in.ProjectIDs,
		SortBy: in.SortBy, Descending: in.Descending, Limit: in.Limit, Offset: in.Offset,
	})
}

// ListAccessibleWithSubOrgs returns the projects the user is in, in its organization and in the
// sub-organizations where its membership is accepted and active.
func (s *Service) ListAccessibleWithSubOrgs(ctx context.Context, actor *auth.Identity) ([]*models.Project, error) {
	subOrgIDs, err := s.deps.Memberships.ActiveSubOrgIDs(ctx, actor.ActorID, actor.OrgID)
	if err != nil {
		return nil, err
	}
	orgIDs := append([]uuid.UUID{actor.OrgID}, subOrgIDs...)
	projectIDs, _, err := s.deps.Memberships.PageReachableProjects(ctx, ReachablePage{
		Member: models.Member{IsUser: true, ID: actor.ActorID}, OrgIDs: orgIDs,
	})
	if err != nil {
		return nil, err
	}
	return s.deps.Projects.ListProjectsByIDs(ctx, projectIDs, orgIDs)
}

// ListDeletedProjects is for an org admin: a deleted project cannot be reached through project
// permissions.
func (s *Service) ListDeletedProjects(ctx context.Context, actor *auth.Identity, projectType models.Type) ([]models.DeletedProject, error) {
	if err := s.deps.OrgPermission.AssertAccessAllProjects(ctx, actor); err != nil {
		return nil, err
	}
	return s.deps.Projects.ListDeletedProjects(ctx, actor.OrgID, projectType)
}
