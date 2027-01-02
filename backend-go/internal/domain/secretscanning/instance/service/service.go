// Package service resolves an organization's Secret Scanning project, creating it on first access.
// Spec: backend/src/ee/services/secret-scanning-v2/secret-scanning-v2-{project-resolver,project-bootstrap,instance-service}.ts
// and backend/src/server/plugins/inject-secret-scanning-project-id.ts.
package service

import (
	"context"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/instance/models"
	"github.com/infisical/api/internal/domain/secretscanning/instance/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OrgAccess enforces the organization's access rules (SSO, MFA, IP allowlists) on the actor; token
// validation only checks membership.
type OrgAccess interface {
	AssertOrgAccess(ctx context.Context, actor *auth.Identity) error
}

type Stores struct {
	Projects store.Store
}

type Deps struct {
	Store     store.Store
	Tx        pgtx.Runner[Stores]
	OrgAccess OrgAccess
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "secret-scanning-instance")), deps: deps}
}

// ResolveActiveProjectID returns the organization's active project, creating it on first access.
func (s *Service) ResolveActiveProjectID(ctx context.Context, actor *auth.Identity) (string, error) {
	if err := s.deps.OrgAccess.AssertOrgAccess(ctx, actor); err != nil {
		return "", err
	}
	return s.Resolve(ctx, actor.OrgID.String())
}

func (s *Service) InstanceState(ctx context.Context, actor *auth.Identity) (models.InstanceState, error) {
	if err := s.deps.OrgAccess.AssertOrgAccess(ctx, actor); err != nil {
		return models.InstanceState{}, err
	}
	projects, err := s.deps.Store.ListProjects(ctx, actor.OrgID.String())
	if err != nil {
		return models.InstanceState{}, err
	}
	return models.NewInstanceState(projects), nil
}

// Resolve returns the organization's active project, creating it (with the org admins as project admins) when
// there is none.
func (s *Service) Resolve(ctx context.Context, orgID string) (string, error) {
	existing, err := s.deps.Store.FindActiveProjectID(ctx, orgID)
	if err != nil {
		return "", err
	}
	if existing != nil {
		return *existing, nil
	}
	var projectID string
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Projects.LockProjectCreation(ctx, orgID); err != nil {
			return err
		}
		// Another request may have created it while this one waited on the lock.
		created, err := st.Projects.FindActiveProjectID(ctx, orgID)
		if err != nil {
			return err
		}
		if created != nil {
			projectID = *created
			return nil
		}
		project, err := st.Projects.CreateProject(ctx, orgID, models.NewProjectSlug())
		if err != nil {
			return err
		}
		admins, err := st.Projects.ListOrgAdmins(ctx, orgID)
		if err != nil {
			return err
		}
		if err := st.Projects.AddProjectAdmins(ctx, orgID, project.ID, admins); err != nil {
			return err
		}
		projectID = project.ID
		return nil
	})
	if err != nil {
		return "", err
	}
	return projectID, nil
}

// FindActiveProjectID returns the organization's active project without creating one.
func (s *Service) FindActiveProjectID(ctx context.Context, orgID string) (*string, error) {
	return s.deps.Store.FindActiveProjectID(ctx, orgID)
}

func (s *Service) IsSecretScanningProject(ctx context.Context, projectID, orgID string) (bool, error) {
	project, err := s.deps.Store.FindProject(ctx, projectID)
	if err != nil {
		return false, err
	}
	return project != nil && project.OrgID == orgID, nil
}

// RequestProjectID picks the project a route that declares a projectId input acts on: the explicit one (which must
// be the org's), else the project in the UI's cookie when still valid, else the active project. It never creates
// the project, since these routes accept tokens whose scopes are checked later, against it.
func (s *Service) RequestProjectID(ctx context.Context, actor *auth.Identity, explicit, cookie string) (string, error) {
	orgID := actor.OrgID.String()
	if explicit = strings.TrimSpace(explicit); explicit != "" {
		ok, err := s.IsSecretScanningProject(ctx, explicit, orgID)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", errutil.NotFound("Secret Scanning project with ID '%s' not found in this organization", explicit)
		}
		return explicit, nil
	}
	if _, err := uuid.Parse(cookie); err == nil && len(cookie) == 36 {
		ok, err := s.IsSecretScanningProject(ctx, cookie, orgID)
		if err != nil {
			return "", err
		}
		if ok {
			return cookie, nil
		}
	}
	active, err := s.deps.Store.FindActiveProjectID(ctx, orgID)
	if err != nil {
		return "", err
	}
	if active == nil {
		return "", errutil.BadRequest("This organization has no Secret Scanning project yet. Open Secret Scanning in Infisical to set it up, or pass a projectId.")
	}
	return *active, nil
}
