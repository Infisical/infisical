// Package service holds the PAM account use cases. Every account check goes through the PAM resource
// permission service: a product admin has no implicit access to accounts.
package service

import (
	"context"
	"encoding/json"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/account/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is a PAM resource permission action (PamResourcePermissionActions).
type Action string

const (
	ActionReadAccounts    Action = "read-accounts"
	ActionCreateAccounts  Action = "create-accounts"
	ActionEditAccounts    Action = "edit-accounts"
	ActionDeleteAccounts  Action = "delete-accounts"
	ActionViewCredentials Action = "view-credentials"
	ActionManageRotation  Action = "manage-rotation"
)

// Projects resolves the caller's organization PAM project.
type Projects interface {
	PamProjectID(ctx context.Context, actor *auth.Identity) (string, error)
}

// Permissions is the PAM resource permission check on one account.
type Permissions interface {
	AssertAccountAccess(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID, action Action) error
}

// Secrets encrypts account secrets with the project data key.
type Secrets interface {
	Decrypt(ctx context.Context, projectID string, blob []byte) ([]byte, error)
}

type Deps struct {
	Store       store.Store
	Projects    Projects
	Permissions Permissions
	Secrets     Secrets
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// View is an account as its readers see it: connection details decrypted, credentials sanitized.
type View struct {
	Detail                     *models.Detail
	ConnectionDetails          map[string]any
	Credentials                map[string]any
	AccessibilityIssues        []models.AccessibilityIssue
	WebAccessUnavailableReason *string
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*View, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	d, err := s.deps.Store.FindDetail(ctx, id)
	if err != nil {
		return nil, err
	}
	if d == nil || !d.Account.BelongsTo(projectID) {
		return nil, errutil.NotFound("%s", models.NotFoundMessage(id))
	}
	if err := s.deps.Permissions.AssertAccountAccess(ctx, actor, projectID, id, d.Account.FolderID(), ActionReadAccounts); err != nil {
		return nil, err
	}
	conn, err := s.decryptJSON(ctx, projectID, d.Account.EncryptedConnectionDetails())
	if err != nil {
		return nil, err
	}
	creds, err := s.decryptJSON(ctx, projectID, d.Account.EncryptedCredentials())
	if err != nil {
		return nil, err
	}
	return &View{
		Detail:                     d,
		ConnectionDetails:          conn,
		Credentials:                models.SanitizeCredentials(d.Template.Type, creds),
		AccessibilityIssues:        d.AccessibilityIssues(),
		WebAccessUnavailableReason: models.WebAccessUnavailableReason(d.Template.Type, conn),
	}, nil
}

func (s *Service) decryptJSON(ctx context.Context, projectID string, blob []byte) (map[string]any, error) {
	plain, err := s.deps.Secrets.Decrypt(ctx, projectID, blob)
	if err != nil {
		return nil, err
	}
	out := map[string]any{}
	if err := json.Unmarshal(plain, &out); err != nil {
		return nil, errutil.InternalServer("Failed to read PAM account secrets").WithErrf("account.decryptJSON: %w", err)
	}
	return out, nil
}
