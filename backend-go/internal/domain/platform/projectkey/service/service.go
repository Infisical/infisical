package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/platform/projectkey/models"
	"github.com/infisical/api/internal/domain/platform/projectkey/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Permission interface {
	AssertProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) error
	AssertMemberEdit(ctx context.Context, actor *auth.Identity, projectID string) error
}

type Memberships interface {
	HasDirectUser(ctx context.Context, projectID, userID string) (bool, error)
}

type Deps struct {
	Store       store.Store
	Permission  Permission
	Memberships Memberships
}

type Service struct{ deps Deps }

func New(_ context.Context, _ *slog.Logger, deps *Deps) *Service { return &Service{deps: *deps} }

type UploadInput struct {
	ProjectID, ReceiverID, EncryptedKey, Nonce string
}

func (s *Service) Upload(ctx context.Context, actor *auth.Identity, in UploadInput) error {
	if err := s.deps.Permission.AssertMemberEdit(ctx, actor, in.ProjectID); err != nil {
		return err
	}
	found, err := s.deps.Memberships.HasDirectUser(ctx, in.ProjectID, in.ReceiverID)
	if err != nil {
		return err
	}
	if !found {
		return errutil.BadRequest("Failed to validate receiver membership").WithName("Upload project keys")
	}
	key, err := models.New(in.ProjectID, in.ReceiverID, actor.ActorID, in.EncryptedKey, in.Nonce)
	if err != nil {
		return err
	}
	return s.deps.Store.Create(ctx, key)
}

func (s *Service) GetLatest(ctx context.Context, actor *auth.Identity, projectID string) (*models.Key, error) {
	if err := s.deps.Permission.AssertProjectAccess(ctx, actor, projectID); err != nil {
		return nil, err
	}
	return s.deps.Store.FindLatest(ctx, projectID, actor.ActorID)
}
