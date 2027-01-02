// Package service reads and replaces a project's Secret Scanning config.
// Spec: findSecretScanningConfigByProjectId and upsertSecretScanningConfig in
// backend/src/ee/services/secret-scanning-v2/secret-scanning-v2-service.ts.
package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/secretscanning/config/models"
	"github.com/infisical/api/internal/domain/secretscanning/config/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is a project permission action on the secret-scanning-configs subject.
type Action string

const (
	ActionRead   Action = "read-configs"
	ActionUpdate Action = "update-configs"
)

type Permission interface {
	AssertConfigs(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

type Plan interface {
	HasSecretScanning(ctx context.Context, orgID string) bool
}

// Projects picks the Secret Scanning project a request acts on from its projectId input and the UI's cookie.
type Projects interface {
	RequestProjectID(ctx context.Context, actor *auth.Identity, explicit, cookie string) (string, error)
}

// Validator reports whether the scanner accepts a config.
type Validator interface {
	ValidateConfig(ctx context.Context, content string) error
}

type Deps struct {
	Store      store.Store
	Permission Permission
	Plan       Plan
	Projects   Projects
	Validator  Validator
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "secret-scanning-config")), deps: deps}
}

// ProjectRef is how a request names its project: the projectId input, else the UI's cookie.
type ProjectRef struct {
	Explicit string
	Cookie   string
}

const planRestriction = "Failed to access Secret Scanning Configuration due to plan restriction. Upgrade plan to enable Secret Scanning."

func (s *Service) authorize(ctx context.Context, actor *auth.Identity, ref ProjectRef, action Action) (string, error) {
	projectID, err := s.deps.Projects.RequestProjectID(ctx, actor, ref.Explicit, ref.Cookie)
	if err != nil {
		return "", err
	}
	if !s.deps.Plan.HasSecretScanning(ctx, actor.OrgID.String()) {
		return "", errutil.BadRequest(planRestriction)
	}
	if err := s.deps.Permission.AssertConfigs(ctx, actor, projectID, action); err != nil {
		return "", err
	}
	return projectID, nil
}

// Get returns the project's config, or nil when it has none, along with the project it resolved.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, ref ProjectRef) (string, *models.Config, error) {
	projectID, err := s.authorize(ctx, actor, ref, ActionRead)
	if err != nil {
		return "", nil, err
	}
	config, err := s.deps.Store.FindByProjectID(ctx, projectID)
	if err != nil {
		return "", nil, err
	}
	return projectID, config, nil
}

// Upsert replaces the project's config after the scanner accepts it.
func (s *Service) Upsert(ctx context.Context, actor *auth.Identity, ref ProjectRef, content *string) (*models.Config, error) {
	projectID, err := s.authorize(ctx, actor, ref, ActionUpdate)
	if err != nil {
		return nil, err
	}
	if models.HasContent(content) {
		if err := s.deps.Validator.ValidateConfig(ctx, *content); err != nil {
			s.logger.DebugContext(ctx, "secret scanning config rejected by the scanner", slog.Any("error", err))
			return nil, errutil.BadRequest("Unable to parse configuration: Check syntax and formatting.")
		}
	}
	return s.deps.Store.Upsert(ctx, projectID, content)
}
