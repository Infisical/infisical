// Package service is PAM device posture: device verifications a user runs before launching a session on, or
// revealing the credentials of, an account whose template requires a compliant device.
package service

import (
	"context"
	"errors"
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

// Account is the account a verification is for.
type Account struct {
	ProjectID string
	FolderID  *uuid.UUID
}

// Accounts reads PAM accounts; a missing account is (nil, nil).
type Accounts interface {
	FindAccount(ctx context.Context, id uuid.UUID) (*Account, error)
}

// Membership checks the caller is a member of the PAM product.
type Membership interface {
	AssertMember(ctx context.Context, actor *auth.Identity, projectID string) error
}

// Permissions checks a PAM resource action on an account.
type Permissions interface {
	AssertAccountAccess(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID, action string) error
}

type Deps struct {
	Store       store.Store
	Projects    Projects
	Accounts    Accounts
	Membership  Membership
	Permissions Permissions
	Now         func() time.Time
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

const (
	actionLaunchSessions  = "launch-sessions"
	actionViewCredentials = "view-credentials"
	codeAttempts          = 3
)

// CreateVerification starts a browser device check; the user completes it with the returned code on the device.
func (s *Service) CreateVerification(ctx context.Context, actor *auth.Identity, accountID uuid.UUID, accessType models.AccessType, forRequest bool) (*models.Verification, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	if err := assertUser(actor); err != nil {
		return nil, err
	}
	account, err := s.deps.Accounts.FindAccount(ctx, accountID)
	if err != nil {
		return nil, err
	}
	if account == nil || account.ProjectID != projectID {
		return nil, errutil.NotFound("Account not found")
	}
	if err := s.deps.Membership.AssertMember(ctx, actor, projectID); err != nil {
		return nil, err
	}
	action := actionLaunchSessions
	if accessType == models.AccessCredential {
		action = actionViewCredentials
	}
	if err := s.deps.Permissions.AssertAccountAccess(ctx, actor, projectID, accountID, account.FolderID, action); err != nil {
		return nil, err
	}
	for attempt := 1; ; attempt++ {
		v, err := models.NewPending(&models.NewPendingInput{ProjectID: projectID, AccountID: accountID, UserID: actor.ActorID,
			AccessType: accessType, ForRequest: forRequest}, s.deps.Now())
		if err != nil {
			return nil, errutil.InternalServer("Failed to start device verification").WithErrf("deviceposture.CreateVerification: %w", err)
		}
		created, err := s.deps.Store.Create(ctx, v)
		if errors.Is(err, store.ErrCodeTaken) && attempt < codeAttempts {
			continue
		}
		if errors.Is(err, store.ErrCodeTaken) {
			return nil, errutil.DatabaseErr("Failed to create PAM device verification").WithErrf("deviceposture.CreateVerification: %w", err)
		}
		return created, err
	}
}
