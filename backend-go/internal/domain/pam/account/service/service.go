// Package service holds the PAM account use cases. Every account check goes through the PAM resource
// permission service: a product admin has no implicit access to accounts.
package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/account/store"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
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
	Encrypt(ctx context.Context, projectID string, plain []byte) ([]byte, error)
	Decrypt(ctx context.Context, projectID string, blob []byte) ([]byte, error)
}

// Membership reports the caller's PAM product role.
type Membership interface {
	IsProductAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error)
}

// Stores are the stores a write runs against inside one transaction.
type Stores struct {
	Accounts store.Store
}

type Deps struct {
	Store       store.Store
	Tx          pgtx.Runner[Stores]
	Projects    Projects
	Permissions Permissions
	Membership  Membership
	Secrets     Secrets
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if logger == nil {
		logger = slog.Default()
	}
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

// Deleted is a removed account with the type its audit event names.
type Deleted struct {
	Account *models.Account
	Type    accounttype.Type
}

// Delete removes an account with its resource memberships. An account another row still references (a rotation
// dependent, a discovery source) is refused with the reference named.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*Deleted, error) {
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
	if err := s.deps.Permissions.AssertAccountAccess(ctx, actor, projectID, id, d.Account.FolderID(), ActionDeleteAccounts); err != nil {
		return nil, err
	}
	live, err := s.deps.Store.HasLiveAccess(ctx, id)
	if err != nil {
		return nil, err
	}
	if live {
		// TODO(port): pam-access-discovery and pam-sessions own reaping access requests/grants and terminating
		// live sessions when their account is deleted.
		return nil, errutil.NotImplemented("Deleting a PAM account with live sessions or open access requests is not supported in this version")
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		return st.Accounts.Delete(ctx, id)
	})
	if errors.Is(err, store.ErrStillReferenced) {
		return nil, s.stillReferenced(ctx, actor, projectID, id)
	}
	if err != nil {
		return nil, err
	}
	return &Deleted{Account: d.Account, Type: d.Template.Type}, nil
}

func (s *Service) stillReferenced(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) error {
	dependents, err := s.deps.Store.ListRotationDependents(ctx, id)
	if err != nil {
		return err
	}
	if len(dependents) > 0 {
		var readable []string
		hidden := 0
		for _, dep := range dependents {
			if s.deps.Permissions.AssertAccountAccess(ctx, actor, projectID, dep.ID(), dep.FolderID(), ActionReadAccounts) == nil {
				readable = append(readable, dep.Name())
			} else {
				hidden++
			}
		}
		var parts []string
		if len(readable) > 0 {
			parts = append(parts, strings.Join(readable, ", "))
		}
		if hidden > 0 {
			parts = append(parts, fmt.Sprintf("%d other account%s", hidden, plural(hidden)))
		}
		return errutil.BadRequest("This account is the rotation account for: %s. Reassign or clear their rotation account before deleting this one.",
			strings.Join(parts, ", and "))
	}
	sources, err := s.deps.Store.ListDiscoverySourceNames(ctx, id)
	if err != nil {
		return err
	}
	if len(sources) > 0 {
		admin, err := s.deps.Membership.IsProductAdmin(ctx, actor, projectID)
		if err != nil {
			return err
		}
		subject := fmt.Sprintf("%d discovery source%s", len(sources), plural(len(sources)))
		if admin {
			quoted := make([]string, len(sources))
			for i, n := range sources {
				quoted[i] = "'" + n + "'"
			}
			subject = fmt.Sprintf("discovery source%s %s", plural(len(sources)), strings.Join(quoted, ", "))
		}
		pronoun := "it"
		if len(sources) > 1 {
			pronoun = "them"
		}
		return errutil.BadRequest("This account is the credential for %s. Point %s at another account, or delete %s, before deleting this account.",
			subject, pronoun, pronoun)
	}
	s.logger.ErrorContext(ctx, "Unhandled FK violation deleting PAM account", slog.String("accountId", id.String()))
	return errutil.BadRequest("This account is still referenced by another resource. Remove that reference before deleting it.")
}

func plural(n int) string {
	if n > 1 {
		return "s"
	}
	return ""
}
