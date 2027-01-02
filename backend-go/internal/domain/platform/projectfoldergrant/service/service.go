package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Action string

const (
	Access Action = ""
	Read   Action = "read-grant"
	Create Action = "create-grant"
	Revoke Action = "revoke-grant"
)

type Permission interface {
	Authorize(ctx context.Context, actor *auth.Identity, projectID string, action Action, scope *Scope) error
}

type Organization interface {
	AllowsSharing(ctx context.Context, orgID uuid.UUID) (bool, error)
}

type Plan interface {
	HasSharing(ctx context.Context, orgID string) bool
}

type Scope struct{ Environment, Path string }

type Location struct {
	Scope
	EnvironmentID uuid.UUID
}

type Folders interface {
	Find(ctx context.Context, projectID string, scope Scope) (uuid.UUID, error)
	Locations(ctx context.Context, projectID string, ids []uuid.UUID) (map[uuid.UUID]Location, error)
}

type Project struct {
	OrgID uuid.UUID
	Slug  string
}

type Projects interface {
	Find(ctx context.Context, projectID string) (*Project, error)
}

type SecretCache interface {
	InvalidateProject(ctx context.Context, projectID string) error
}

type Deps struct {
	Store        store.Store
	Permission   Permission
	Organization Organization
	Plan         Plan
	Folders      Folders
	Projects     Projects
	SecretCache  SecretCache
}

type Service struct{ deps *Deps }

func New(_ context.Context, _ *slog.Logger, deps *Deps) *Service { return &Service{deps: deps} }

type CreateInput struct {
	SourceProjectID, TargetProjectID string
	Scope
}

func sharingDisabled() error {
	return errutil.Forbidden("Cross-project secret sharing is not enabled for this organization")
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.Grant, error) {
	licensed := s.deps.Plan.HasSharing(ctx, actor.OrgID.String())
	enabled, err := s.deps.Organization.AllowsSharing(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if !licensed || !enabled {
		return nil, sharingDisabled()
	}
	in.Path = models.CanonicalPath(in.Path)
	if err := s.deps.Permission.Authorize(ctx, actor, in.SourceProjectID, Create, &in.Scope); err != nil {
		return nil, err
	}
	folder, err := s.deps.Folders.Find(ctx, in.SourceProjectID, in.Scope)
	if err != nil {
		return nil, err
	}
	if folder == uuid.Nil {
		return nil, errutil.NotFound("Folder not found at path '%s' in environment '%s'", in.Path, in.Environment)
	}
	target, err := s.deps.Projects.Find(ctx, in.TargetProjectID)
	if err != nil {
		return nil, err
	}
	if target == nil || target.OrgID != actor.OrgID {
		return nil, errutil.NotFound("Target project not found in this organization")
	}
	grant, err := models.New(in.SourceProjectID, folder, in.TargetProjectID)
	if err != nil {
		return nil, err
	}
	exists, err := s.deps.Store.Exists(ctx, grant)
	if err != nil {
		return nil, err
	}
	if exists {
		return nil, errutil.BadRequest("A grant already exists for this folder and target project")
	}
	created, err := s.deps.Store.Create(ctx, grant)
	if err != nil {
		return nil, err
	}
	return created, s.deps.SecretCache.InvalidateProject(ctx, in.TargetProjectID)
}

type ListedGrant struct {
	models.Listing
	Path string
}

func (s *Service) ListOutgoing(ctx context.Context, actor *auth.Identity, source string) ([]ListedGrant, error) {
	enabled, err := s.deps.Organization.AllowsSharing(ctx, actor.OrgID)
	if err != nil || !enabled {
		return []ListedGrant{}, err
	}
	if err := s.deps.Permission.Authorize(ctx, actor, source, Read, nil); err != nil {
		return nil, err
	}
	grants, err := s.deps.Store.ListOutgoing(ctx, source)
	if err != nil {
		return nil, err
	}
	return s.addPaths(ctx, grants)
}

func (s *Service) ListIncoming(ctx context.Context, actor *auth.Identity, target string) ([]ListedGrant, error) {
	enabled, err := s.deps.Organization.AllowsSharing(ctx, actor.OrgID)
	if err != nil || !enabled {
		return []ListedGrant{}, err
	}
	if err := s.deps.Permission.Authorize(ctx, actor, target, Access, nil); err != nil {
		return nil, err
	}
	grants, err := s.deps.Store.ListIncoming(ctx, target)
	if err != nil {
		return nil, err
	}
	return s.addPaths(ctx, grants)
}

func (s *Service) addPaths(ctx context.Context, grants []models.Listing) ([]ListedGrant, error) {
	byProject := make(map[string][]uuid.UUID)
	for _, g := range grants {
		r := g.Grant.Record()
		byProject[r.SourceProjectID] = append(byProject[r.SourceProjectID], r.SourceFolderID)
	}
	paths := make(map[string]map[uuid.UUID]Location, len(byProject))
	for projectID, folders := range byProject {
		locations, err := s.deps.Folders.Locations(ctx, projectID, folders)
		if err != nil {
			return nil, err
		}
		paths[projectID] = locations
	}
	out := make([]ListedGrant, 0, len(grants))
	for _, g := range grants {
		r := g.Grant.Record()
		path := "/"
		if location, ok := paths[r.SourceProjectID][r.SourceFolderID]; ok {
			path = location.Path
		}
		out = append(out, ListedGrant{Listing: g, Path: path})
	}
	return out, nil
}

func (s *Service) findGrant(ctx context.Context, source string, id uuid.UUID) (*models.Grant, error) {
	g, err := s.deps.Store.Find(ctx, id)
	if err != nil {
		return nil, err
	}
	if g == nil || !g.IsFrom(source) {
		return nil, errutil.NotFound("Grant not found")
	}
	return g, nil
}

func (s *Service) location(ctx context.Context, g *models.Grant) (Location, bool, error) {
	r := g.Record()
	locations, err := s.deps.Folders.Locations(ctx, r.SourceProjectID, []uuid.UUID{r.SourceFolderID})
	location, found := locations[r.SourceFolderID]
	return location, found, err
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, source string, id uuid.UUID) (*models.Grant, Scope, error) {
	enabled, err := s.deps.Organization.AllowsSharing(ctx, actor.OrgID)
	if err != nil {
		return nil, Scope{}, err
	}
	if !enabled {
		return nil, Scope{}, sharingDisabled()
	}
	g, err := s.findGrant(ctx, source, id)
	if err != nil {
		return nil, Scope{}, err
	}
	loc, found, err := s.location(ctx, g)
	if err != nil {
		return nil, Scope{}, err
	}
	if !found {
		return nil, Scope{}, errutil.NotFound("Grant not found")
	}
	if err := s.deps.Permission.Authorize(ctx, actor, source, Revoke, &loc.Scope); err != nil {
		return nil, Scope{}, err
	}
	deleted, err := s.deps.Store.Delete(ctx, id)
	if err != nil {
		return nil, Scope{}, err
	}
	if err := s.deps.SecretCache.InvalidateProject(ctx, g.Record().TargetProjectID); err != nil {
		return nil, Scope{}, err
	}
	if deleted == nil {
		return nil, Scope{}, errutil.InternalServer("Project folder grant was not deleted")
	}
	return deleted, loc.Scope, nil
}

func (s *Service) Usage(ctx context.Context, actor *auth.Identity, source string, id uuid.UUID) (models.Usage, error) {
	g, err := s.findGrant(ctx, source, id)
	if err != nil {
		return models.Usage{}, err
	}
	if err := s.deps.Permission.Authorize(ctx, actor, source, Read, nil); err != nil {
		return models.Usage{}, err
	}
	loc, found, err := s.location(ctx, g)
	if err != nil || !found {
		return models.Usage{}, err
	}
	project, err := s.deps.Projects.Find(ctx, source)
	if err != nil || project == nil {
		return models.Usage{}, err
	}
	return s.deps.Store.CountUsage(ctx, store.UsageQuery{TargetProjectID: g.Record().TargetProjectID,
		SourceProjectSlug: project.Slug, SourceEnvironmentID: loc.EnvironmentID, SourceEnvironmentSlug: loc.Environment, SourcePath: loc.Path})
}
