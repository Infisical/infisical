// Package service implements the secret change request use cases (the /api/v1/secret-approval-requests routes).
package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Checker is the actor's secrets-manager permission in a project.
type Checker interface {
	CanReadSecretApprovalRequests() bool
}

type Permissions interface {
	Resolve(ctx context.Context, actor *auth.Identity, projectID string) (Checker, error)
}

type Deps struct {
	Store       store.Store
	Permissions Permissions
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// visibleTo returns nil when the actor may read every change request of the project, else the actor's own ID:
// without the permission an actor sees only the requests they made or can approve.
func (s *Service) visibleTo(ctx context.Context, actor *auth.Identity, projectID string) (*string, error) {
	if actor.Actor == auth.ActorTypeService {
		return nil, errutil.BadRequest("Cannot use service token")
	}
	checker, err := s.deps.Permissions.Resolve(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if checker.CanReadSecretApprovalRequests() {
		return nil, nil
	}
	userID := actor.ActorID.String()
	return &userID, nil
}

func (s *Service) Count(ctx context.Context, actor *auth.Identity, projectID string, policyID *string) (*models.Counts, error) {
	userID, err := s.visibleTo(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return s.deps.Store.Count(ctx, models.CountFilter{ProjectID: projectID, PolicyID: policyID, VisibleToUserID: userID})
}
