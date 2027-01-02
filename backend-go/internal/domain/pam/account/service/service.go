// Package service holds the PAM account use cases. Every account check goes through the PAM resource
// permission service: a product admin has no implicit access to accounts.
package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/account/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is a PAM resource permission action (PamResourcePermissionActions).
// PermissionSubject is the CASL subject of every PAM resource permission.
const PermissionSubject = "pam-resource"

type Action string

const (
	ActionReadAccounts    Action = "read-accounts"
	ActionCreateAccounts  Action = "create-accounts"
	ActionEditAccounts    Action = "edit-accounts"
	ActionDeleteAccounts  Action = "delete-accounts"
	ActionViewCredentials Action = "view-credentials"
	ActionManageRotation  Action = "manage-rotation"
	ActionManageMembers   Action = "manage-members"
)

// Projects resolves the caller's organization PAM project.
type Projects interface {
	PamProjectID(ctx context.Context, actor *auth.Identity) (string, error)
}

// Permissions is the PAM resource permission check on one account.
type Permissions interface {
	AssertAccountAccess(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID, action Action) error
	AccountPermission(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID) (*AccountPermission, error)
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

// AccountPermission is the caller's effective permission on one account: its folder and account roles together.
type AccountPermission struct {
	Rules       [][]string
	allowed     map[Action]bool
	Memberships []ResourceMembership
}

type ResourceMembership struct {
	ID              uuid.UUID
	ActorUserID     *uuid.UUID
	ActorIdentityID *uuid.UUID
	ActorGroupID    *uuid.UUID
	ResourceID      string
	Roles           []MembershipRole
}

type MembershipRole struct {
	Role           string
	CustomRoleSlug *string
}

// Grant adds one role's actions, packed as a CASL rule.
func (p *AccountPermission) Grant(actions []Action) {
	if p.allowed == nil {
		p.allowed = map[Action]bool{}
	}
	names := make([]string, len(actions))
	for i, a := range actions {
		names[i] = string(a)
		p.allowed[a] = true
	}
	p.Rules = append(p.Rules, []string{strings.Join(names, ","), PermissionSubject})
}

func (p *AccountPermission) Can(a Action) bool { return p.allowed[a] }

func (p *AccountPermission) Assert(a Action) error {
	if p.Can(a) {
		return nil
	}
	return errutil.PermissionDenied(string(a), PermissionSubject, []any{})
}

func (p *AccountPermission) HeldOn(resourceID string) bool {
	for _, m := range p.Memberships {
		if m.ResourceID == resourceID {
			return true
		}
	}
	return false
}

// Permissions is getAccountPermissions: a caller with no role on the account or its folder holds nothing, and is
// refused for read-accounts like a member without it. Only member managers see the membership roster.
func (s *Service) Permissions(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*AccountPermission, error) {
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
	perm, err := s.deps.Permissions.AccountPermission(ctx, actor, projectID, id, d.Account.FolderID())
	if err != nil {
		return nil, err
	}
	if err := perm.Assert(ActionReadAccounts); err != nil {
		return nil, err
	}
	out := &AccountPermission{Rules: perm.Rules, allowed: perm.allowed, Memberships: []ResourceMembership{}}
	if perm.Can(ActionManageMembers) {
		out.Memberships = perm.Memberships
	}
	return out, nil
}
