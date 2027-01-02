// Package service holds an account's own reads and changes: the profile, the name and how it signs in.
package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/domain/platform/useraccount/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Deps struct {
	Store       store.Store
	Memberships Memberships
	MemberRead  MemberReadAccess
	Orgs        OrgNames
	SupportDesk SupportDesk
	Deletion    DeletionFacts
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func userNotFound(userID, name string) error {
	return errutil.NotFound("User with ID '%s' not found", userID).WithName(name)
}

// GetProfile is the account with the user's key material, as its owner sees it.
func (s *Service) GetProfile(ctx context.Context, userID string) (*models.Profile, error) {
	profile, err := s.deps.Store.FindProfile(ctx, userID)
	if err != nil {
		return nil, err
	}
	if profile == nil {
		return nil, userNotFound(userID, "GetMe")
	}
	return profile, nil
}

// FindUser returns nil when the user does not exist.
func (s *Service) FindUser(ctx context.Context, userID string, from pgtx.ReadFrom) (*models.User, error) {
	return s.deps.Store.FindByID(ctx, userID, from)
}

func (s *Service) Rename(ctx context.Context, userID, firstName, lastName string) (*models.User, error) {
	// The primary, so the row returned reflects every earlier write.
	user, err := s.deps.Store.FindByID(ctx, userID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, userNotFound(userID, "UpdateUserName")
	}
	user.Rename(firstName, lastName)
	saved, err := s.deps.Store.SaveName(ctx, user)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, userNotFound(userID, "UpdateUserName")
	}
	return saved, nil
}

func (s *Service) ChangeAuthMethods(ctx context.Context, userID string, methods []models.AuthMethod) (*models.User, error) {
	// The primary: the LDAP rule must see the methods the account has now.
	user, err := s.deps.Store.FindByID(ctx, userID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, userNotFound(userID, "UpdateAuthMethods")
	}
	if err := user.ChangeAuthMethods(methods); err != nil {
		return nil, err
	}
	saved, err := s.deps.Store.SaveAuthMethods(ctx, user)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, userNotFound(userID, "UpdateAuthMethods")
	}
	return saved, nil
}
