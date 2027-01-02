// Package service holds the use cases of Agent Vault sessions.
// Spec: backend/src/ee/services/agent-vault-session/agent-vault-session-service.ts and the session-token half of
// backend/src/ee/services/agent-vault-proxy/agent-vault-proxy-service.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/session/models"
	"github.com/infisical/api/internal/domain/agentvault/session/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a ProjectPermissionAgentVaultSessionActions value on the agent-vault-sessions subject.
type Action string

const (
	ActionRead      Action = "read"
	ActionCreate    Action = "create"
	ActionEdit      Action = "edit"
	ActionRevoke    Action = "revoke"
	ActionReadAny   Action = "read-any"
	ActionEditAny   Action = "edit-any"
	ActionRevokeAny Action = "revoke-any"
)

const permissionSubject = "agent-vault-sessions"

// Actions are the session actions the actor holds in a project.
type Actions map[Action]bool

func (a Actions) assert(action Action) error {
	if a[action] {
		return nil
	}
	return errutil.PermissionDenied(string(action), permissionSubject, []any{})
}

// Permission resolves the actor's session actions in an Agent Vault project.
type Permission interface {
	SessionActions(ctx context.Context, actor *auth.Identity, projectID string) (Actions, error)
}

// Projects finds the Agent Vault project a session belongs to.
type Projects interface {
	// ResolveFromSession returns the project of the org's session, failing with NotFound naming the session when
	// there is none or the actor is not a member.
	ResolveFromSession(ctx context.Context, actor *auth.Identity, sessionID uuid.UUID) (string, error)
	// OrgOf returns the organization of the project, "" when the project is gone.
	OrgOf(ctx context.Context, projectID string) (string, error)
}

// OwnerUser is a user's account as an audit log names them.
type OwnerUser struct {
	Username string
	Email    *string
}

// Users reads a user's account, nil when it is gone.
type Users interface {
	FindUser(ctx context.Context, userID uuid.UUID) (*OwnerUser, error)
}

// AppSignIns ends what an MCP session was signed in with.
type AppSignIns interface {
	// MarkManagedMcpRevoked makes the managed MCP gateway refuse the session before its cached resolve expires.
	MarkManagedMcpRevoked(ctx context.Context, sessionID uuid.UUID) error
	EndSignIn(ctx context.Context, tokenSessionID, userID string) error
}

type Stores struct {
	Sessions store.Store
}

type Deps struct {
	Tx         pgtx.Runner[Stores]
	Sessions   store.Store
	Projects   Projects
	Permission Permission
	Users      Users
	AppSignIns AppSignIns
	Now        func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

// ResolveProject returns the project of the session the actor asks about.
func (s *Service) ResolveProject(ctx context.Context, actor *auth.Identity, sessionID uuid.UUID) (string, error) {
	return s.deps.Projects.ResolveFromSession(ctx, actor, sessionID)
}

func sessionNotFound(id uuid.UUID) error {
	return errutil.NotFound("Session with ID '%s' not found", id)
}

// findVisible reads a session the actor may not see exactly like one that does not exist.
func (s *Service) findVisible(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, reachesAny bool) (*models.Listing, error) {
	var owner *store.Owner
	if !reachesAny {
		o, err := ownerOf(actor)
		if err != nil {
			return nil, err
		}
		owner = o
	}
	listing, err := s.deps.Sessions.FindListing(ctx, projectID, id, owner, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if listing == nil {
		return nil, sessionNotFound(id)
	}
	return listing, nil
}

// ownerOf is who holds sessions: only a user or a machine identity does.
func ownerOf(actor *auth.Identity) (*store.Owner, error) {
	id := actor.ActorID
	switch actor.Actor {
	case auth.ActorTypeUser:
		return &store.Owner{UserID: &id}, nil
	case auth.ActorTypeIdentity:
		return &store.Owner{IdentityID: &id}, nil
	}
	return nil, errutil.BadRequest("Only a user or machine identity can hold an Agent Vault session")
}

// Revoked is a session after a revoke. RevokedNow is false when it was already over, so a repeat is not audited.
type Revoked struct {
	Listing    *models.Listing
	Metadata   []models.MetadataEntry
	RevokedNow bool
}

// Revoke ends a session. Revoking twice succeeds with the original revokedAt.
func (s *Service) Revoke(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*Revoked, error) {
	actions, err := s.deps.Permission.SessionActions(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := actions.assert(ActionRevoke); err != nil {
		return nil, err
	}
	listing, err := s.findVisible(ctx, actor, projectID, id, actions[ActionRevokeAny])
	if err != nil {
		return nil, err
	}
	metadata, err := s.deps.Sessions.Metadata(ctx, id)
	if err != nil {
		return nil, err
	}
	if listing.Session.RevokedAt() != nil {
		return &Revoked{Listing: listing, Metadata: metadata}, nil
	}

	var revoked *models.Session
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		// The timestamp comes from the written row: a read-back could land on a replica that has not seen it.
		if revoked, err = st.Sessions.RevokeIfActive(ctx, id, s.deps.Now()); err != nil {
			return err
		}
		// Revoked now or found already over, the session can't use what was sent with it again.
		return st.Sessions.DeleteInlineSecrets(ctx, id)
	})
	if err != nil {
		return nil, err
	}

	if revoked != nil {
		// Outside the transaction: deleting the sign-in sets this row's link to NULL, which would wait on its lock.
		if signIn := revoked.AppSignIn(); signIn != nil {
			if err := s.deps.AppSignIns.MarkManagedMcpRevoked(ctx, signIn.SessionID); err != nil {
				s.logger.WarnContext(ctx, "Failed to mark a revoked Agent Vault app session for the MCP gateway",
					slog.String("sessionId", id.String()), slog.Any("error", err))
			}
			if signIn.TokenSessionID != "" {
				if err := s.deps.AppSignIns.EndSignIn(ctx, signIn.TokenSessionID, signIn.UserID); err != nil {
					s.logger.WarnContext(ctx, "Failed to end the app sign-in of a revoked Agent Vault session",
						slog.String("sessionId", id.String()), slog.Any("error", err))
				}
			}
		}
		return &Revoked{Listing: listing.Refreshed(revoked), Metadata: metadata, RevokedNow: true}, nil
	}

	// Nothing was written: a concurrent revoke won, or the session was orphaned, which already reads as revoked.
	current, err := s.deps.Sessions.FindByID(ctx, projectID, id, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if current != nil {
		listing = listing.Refreshed(current)
	}
	return &Revoked{Listing: listing, Metadata: metadata}, nil
}

// RevokedWithToken is a session ended by whoever holds its token.
type RevokedWithToken struct {
	Session    *models.Session
	RevokedNow bool
	OrgID      string
	// OwnerUser is the user holding the session, nil for a machine identity's.
	OwnerUser *OwnerUser
	Audit     models.AuditDescription
}

func invalidToken() error {
	return errutil.Unauthorized("This Agent Vault session token is not valid")
}

// RevokeWithToken ends the session the token belongs to, like Vault's token revoke: holding the token already
// lets its holder use it, so nothing checks the owner can still reach the project.
func (s *Service) RevokeWithToken(ctx context.Context, token string) (*RevokedWithToken, error) {
	session, err := s.deps.Sessions.FindByTokenHash(ctx, models.HashToken(token), pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if session == nil {
		return nil, invalidToken()
	}
	orgID, err := s.deps.Projects.OrgOf(ctx, session.ProjectID())
	if err != nil {
		return nil, err
	}
	if orgID == "" {
		return nil, invalidToken()
	}

	var revoked, current *models.Session
	var listing *models.Listing
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		if session.RevokedAt() == nil {
			if revoked, err = st.Sessions.RevokeIfActive(ctx, session.ID(), s.deps.Now()); err != nil {
				return err
			}
		}
		if err := st.Sessions.DeleteInlineSecrets(ctx, session.ID()); err != nil {
			return err
		}
		current = revoked
		if current == nil {
			if current, err = st.Sessions.FindByID(ctx, session.ProjectID(), session.ID(), pgtx.Primary); err != nil {
				return err
			}
		}
		listing, err = st.Sessions.FindListing(ctx, session.ProjectID(), session.ID(), nil, pgtx.Primary)
		return err
	})
	if err != nil {
		return nil, err
	}
	if current == nil {
		current = session
	}

	owner, err := s.describeOwner(ctx, session)
	if err != nil {
		return nil, err
	}
	description := session.SnapshotAuditDescription()
	if listing != nil {
		description = listing.AuditDescription()
	}
	return &RevokedWithToken{Session: current, RevokedNow: revoked != nil, OrgID: orgID, OwnerUser: owner, Audit: description}, nil
}

func (s *Service) describeOwner(ctx context.Context, session *models.Session) (*OwnerUser, error) {
	if session.UserID() == nil {
		return nil, nil
	}
	user, err := s.deps.Users.FindUser(ctx, *session.UserID())
	if err != nil || user != nil {
		return user, err
	}
	username := session.ActorName()
	if session.ActorEmail() != nil {
		username = *session.ActorEmail()
	}
	return &OwnerUser{Username: username, Email: session.ActorEmail()}, nil
}
