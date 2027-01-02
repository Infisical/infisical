// Package service reads and changes a project's certificate cleanup configuration. Only project admins may.
package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/models"
	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Stores struct{ Configs store.Store }

// Roles reports whether the actor holds the admin role on the Certificate Manager project.
type Roles interface {
	IsProjectAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error)
}

type Deps struct {
	Store store.Store
	Tx    pgtx.Runner[Stores]
	Roles Roles
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func (s *Service) assertAdmin(ctx context.Context, actor *auth.Identity, projectID, message string) error {
	ok, err := s.deps.Roles.IsProjectAdmin(ctx, actor, projectID)
	if err != nil {
		return err
	}
	if !ok {
		return errutil.Forbidden("%s", message)
	}
	return nil
}

// Get returns nil when the project has never configured cleanup.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, projectID string) (*models.Config, error) {
	if err := s.assertAdmin(ctx, actor, projectID, "Only admins can access certificate cleanup configuration"); err != nil {
		return nil, err
	}
	return s.deps.Store.FindByProjectID(ctx, projectID)
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, projectID string, in models.Settings) (*models.Config, error) {
	if err := s.assertAdmin(ctx, actor, projectID, "Only admins can modify certificate cleanup configuration"); err != nil {
		return nil, err
	}
	var saved *models.Config
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		existing, err := st.Configs.FindByProjectIDForUpdate(ctx, projectID)
		if err != nil {
			return err
		}
		if existing == nil {
			saved, err = st.Configs.Create(ctx, models.NewConfig(projectID, in))
			return err
		}
		existing.Apply(in)
		saved, err = st.Configs.UpdateSettings(ctx, existing)
		return err
	})
	if err != nil {
		return nil, err
	}
	return saved, nil
}
