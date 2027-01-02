// Package service picks the Certificate Manager project ("instance") a request acts on and lets an admin
// choose the organization's default.
// Spec: backend/src/services/cert-manager-instance and backend/src/server/plugins/inject-cert-manager-project-id.ts.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/models"
	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is an organization permission action on the certificate-manager subject.
type Action string

const (
	ActionRead           Action = "read"
	ActionManageInstance Action = "manage-instance"
)

// OrgPermission checks the actor's organization permission on the certificate-manager subject.
type OrgPermission interface {
	// Load fails when the actor has no permission in the organization at all.
	Load(ctx context.Context, actor *auth.Identity) error
	Assert(ctx context.Context, actor *auth.Identity, action Action) error
}

type Deps struct {
	Store      store.Store
	Permission OrgPermission
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "cert-manager-instance")), deps: deps}
}

func errNotSetUp() error {
	return errutil.BadRequest("Certificate Manager has not been set up for this organization. Contact your administrator.")
}

func errInvalidProject() error { return errutil.BadRequest("Invalid Certificate Manager project.") }

// ResolveProject picks the project a Certificate Manager request acts on: the one it names (which must be a
// Certificate Manager project of the actor's organization), else a valid one from the active-project cookie,
// else the organization's only or default project. It returns "" when the organization has several projects and
// no default, as the TS resolver does.
func (s *Service) ResolveProject(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error) {
	if explicitProjectID != "" {
		if _, err := uuid.Parse(explicitProjectID); err != nil {
			return "", errInvalidProject()
		}
		valid, err := s.deps.Store.IsCertManagerProject(ctx, explicitProjectID, actor.OrgID)
		if err != nil {
			return "", err
		}
		if !valid {
			return "", errInvalidProject()
		}
		return explicitProjectID, nil
	}
	if cookieProjectID != "" {
		if _, err := uuid.Parse(cookieProjectID); err == nil {
			valid, err := s.deps.Store.IsCertManagerProject(ctx, cookieProjectID, actor.OrgID)
			if err != nil {
				return "", err
			}
			if valid {
				return cookieProjectID, nil
			}
		}
	}
	return s.ResolveOrgProject(ctx, actor.OrgID)
}

// ResolveOrgProject is the organization's only Certificate Manager project, else its default.
func (s *Service) ResolveOrgProject(ctx context.Context, orgID uuid.UUID) (string, error) {
	projects, err := s.deps.Store.ListProjects(ctx, orgID)
	if err != nil {
		return "", err
	}
	switch len(projects) {
	case 0:
		return "", errNotSetUp()
	case 1:
		return projects[0].ID, nil
	}
	org, err := s.deps.Store.FindOrg(ctx, orgID)
	if err != nil {
		return "", err
	}
	if org == nil {
		return "", errutil.BadRequest("Organization not found.")
	}
	if org.DefaultProjectID == nil {
		return "", nil
	}
	return *org.DefaultProjectID, nil
}

func (s *Service) loadInstances(ctx context.Context, orgID uuid.UUID) (*models.Instances, error) {
	org, err := s.deps.Store.FindOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if org == nil {
		return nil, errutil.NotFound("Organization not found")
	}
	projects, err := s.deps.Store.ListProjects(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return models.NewInstances(projects, *org), nil
}

// GetInstanceState needs only organization membership.
func (s *Service) GetInstanceState(ctx context.Context, actor *auth.Identity) (*models.Instances, error) {
	if err := s.deps.Permission.Load(ctx, actor); err != nil {
		return nil, err
	}
	return s.loadInstances(ctx, actor.OrgID)
}

// ActiveProjectChange is the result of choosing a new default project.
type ActiveProjectChange struct {
	Project                 models.Project
	PreviousActiveProjectID *string
}

func (s *Service) SetActiveProject(ctx context.Context, actor *auth.Identity, projectID string) (*ActiveProjectChange, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionManageInstance); err != nil {
		return nil, err
	}
	projects, err := s.deps.Store.ListProjects(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	var target *models.Project
	for i := range projects {
		if projects[i].ID == projectID {
			target = &projects[i]
			break
		}
	}
	if target == nil {
		return nil, errutil.BadRequest("The selected project is not a Certificate Manager project in this organization.")
	}
	org, err := s.deps.Store.FindOrg(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	var previous *string
	if org != nil {
		previous = org.DefaultProjectID
	}
	if err := s.deps.Store.SetDefaultProject(ctx, actor.OrgID, projectID); err != nil {
		return nil, err
	}
	return &ActiveProjectChange{Project: *target, PreviousActiveProjectID: previous}, nil
}

// LegacyInstances are every Certificate Manager project with what it holds.
type LegacyInstances struct {
	Instances *models.Instances
	Counts    map[string]models.ResourceCounts
}

func (s *Service) ListLegacyInstances(ctx context.Context, actor *auth.Identity) (*LegacyInstances, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	instances, err := s.loadInstances(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	result := &LegacyInstances{Instances: instances, Counts: map[string]models.ResourceCounts{}}
	if len(instances.Projects()) == 0 {
		return result, nil
	}
	ids := make([]string, len(instances.Projects()))
	for i, p := range instances.Projects() {
		ids[i] = p.ID
	}
	result.Counts, err = s.deps.Store.CountResources(ctx, ids)
	if err != nil {
		return nil, err
	}
	return result, nil
}
