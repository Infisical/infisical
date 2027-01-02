// Package service is PAM device posture: device verifications a user runs before launching a session on, or
// revealing the credentials of, an account whose template requires a compliant device.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/deviceposture/models"
	"github.com/infisical/api/internal/domain/pam/deviceposture/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Projects resolves the organization's PAM project.
type Projects interface {
	PamProjectID(ctx context.Context, actor *auth.Identity) (string, error)
}

type Deps struct {
	Store    store.Store
	Projects Projects
	Now      func() time.Time
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{deps: deps, logger: logger}
}

const verificationNotFound = "Device verification not found"

func assertUser(actor *auth.Identity) error {
	if actor.Actor != auth.ActorTypeUser {
		return errutil.Forbidden("Only users can check a device. Machine identities have no device.")
	}
	return nil
}

// GetVerification returns a verification to the user who started it.
func (s *Service) GetVerification(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.View, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	if err := assertUser(actor); err != nil {
		return nil, err
	}
	v, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if v == nil || !v.StartedBy(projectID, actor.ActorID) {
		return nil, errutil.NotFound(verificationNotFound)
	}
	view := v.View(s.deps.Now())
	return &view, nil
}
