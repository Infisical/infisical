package server

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	sessionhandler "github.com/infisical/api/internal/domain/agentvault/session/handler"
	sessionservice "github.com/infisical/api/internal/domain/agentvault/session/service"
	sessionstore "github.com/infisical/api/internal/domain/agentvault/session/store"
	"github.com/infisical/api/internal/domain/agentvault/unported"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	usersessionmodels "github.com/infisical/api/internal/domain/platform/usersession/models"
	usersessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	RegisterDomain(Domain{
		Name:  "agentvault/session",
		Build: func(context.Context, *Wiring) error { return nil },
		// Built here rather than in Build: it needs the user session service, resolved once every Build has run.
		Mount: func(w *Wiring) {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := sessionservice.New(context.Background(), w.Logger, &sessionservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) sessionservice.Stores {
					return sessionservice.Stores{Sessions: sessionstore.NewPostgres(c)}
				}),
				Sessions:   sessionstore.NewPostgres(conn),
				Projects:   agentVaultSessionProjects{db: w.Infra.DB, permission: w.Services.Platform.Permission},
				Permission: agentVaultSessionPermission{w.Services.Platform.Permission},
				Users:      agentVaultSessionUsers{db: w.Infra.DB},
				AppSignIns: agentVaultAppSignIns{
					keys: w.Infra.KeyStore, sessions: Resolve[*usersessionservice.Service](w, UserSessionServiceName),
				},
			})
			handler := sessionhandler.New(w.Logger, svc, w.Services.Platform.AuditLog, Resolve[*telemetryservice.Service](w, telemetryServiceName))
			w.Router.Route("/api/v1/agent-vault/sessions", func(r *route.Router) {
				handler.RegisterSessions(r)
				unported.RegisterSessions(r)
			})
			w.Router.Route("/api/v1/agent-vault/session", func(r *route.Router) {
				handler.RegisterSessionToken(r)
				unported.RegisterSessionToken(r)
			})
		},
	})
}

// agentVaultSessionPermission gives the built-in admin every session action and any other member the member set,
// as the Agent Vault roles do: Agent Vault issues only admin and member, and a custom role or an additional
// privilege gets the member set. GetProjectPermission still decides membership, org and project type.
// TODO(port): agent-vault-core — use the Agent Vault permission service once it is on the base branch.
type agentVaultSessionPermission struct{ permission *permission.Service }

func (p agentVaultSessionPermission) SessionActions(ctx context.Context, actor *auth.Identity, projectID string) (sessionservice.Actions, error) {
	result, err := p.permission.GetProjectPermission(ctx, agentVaultPermissionArgs(actor, projectID))
	if err != nil {
		return nil, err
	}
	actions := sessionservice.Actions{
		sessionservice.ActionRead: true, sessionservice.ActionCreate: true, sessionservice.ActionEdit: true,
		sessionservice.ActionRevoke: true,
	}
	if isBuiltInAgentVaultAdmin(result) {
		actions[sessionservice.ActionReadAny] = true
		actions[sessionservice.ActionEditAny] = true
		actions[sessionservice.ActionRevokeAny] = true
	}
	return actions, nil
}

func agentVaultPermissionArgs(actor *auth.Identity, projectID string) *permission.GetProjectPermissionArgs {
	return &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectType(agentVaultProjectType),
	}
}

// agentVaultSessionProjects reads projects and agent_vault_sessions directly.
// TODO(port): agent-vault-core — move behind the Agent Vault project resolver once it is on the base branch.
type agentVaultSessionProjects struct {
	db         pg.DB
	permission *permission.Service
}

func (p agentVaultSessionProjects) ResolveFromSession(ctx context.Context, actor *auth.Identity, sessionID uuid.UUID) (string, error) {
	notFound := errutil.NotFound("Session with ID '%s' not found", sessionID)
	var projectID string
	err := p.db.Replica().QueryRow(ctx, `SELECT pr.id FROM agent_vault_sessions s JOIN projects pr ON pr.id = s."projectId"
		WHERE s.id = @id AND pr."orgId" = @orgId AND pr.type = @type AND pr."deleteAfter" IS NULL`,
		pgx.NamedArgs{"id": sessionID, "orgId": actor.OrgID, "type": agentVaultProjectType}).Scan(&projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", notFound
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find the session").WithErrf("agentVaultSessionProjects.ResolveFromSession: %w", err)
	}
	if _, err := p.permission.GetProjectPermission(ctx, agentVaultPermissionArgs(actor, projectID)); err != nil {
		var e *errutil.Error
		if errors.As(err, &e) && e.Name == "ProjectMembershipNotFound" {
			return "", notFound
		}
		return "", err
	}
	return projectID, nil
}

// OrgOf reads the primary: a token revoke follows straight on from a mint.
func (p agentVaultSessionProjects) OrgOf(ctx context.Context, projectID string) (string, error) {
	var orgID string
	err := p.db.Primary().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find the project").WithErrf("agentVaultSessionProjects.OrgOf: %w", err)
	}
	return orgID, nil
}

// TODO(port): user — read through the user account service once it exposes a lookup by id.
type agentVaultSessionUsers struct{ db pg.DB }

func (u agentVaultSessionUsers) FindUser(ctx context.Context, userID uuid.UUID) (*sessionservice.OwnerUser, error) {
	var user sessionservice.OwnerUser
	err := u.db.Replica().QueryRow(ctx, `SELECT username, email FROM users WHERE id = @id`, pgx.NamedArgs{"id": userID}).
		Scan(&user.Username, &user.Email)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find the user").WithErrf("agentVaultSessionUsers.FindUser: %w", err)
	}
	return &user, nil
}

// managedMcpRevokedMarkerTTL outlives the managed MCP gateway's cached resolve of a session.
const managedMcpRevokedMarkerTTL = 5 * time.Minute

type agentVaultAppSignIns struct {
	keys     keystore.KeyStore
	sessions *usersessionservice.Service
}

func (a agentVaultAppSignIns) MarkManagedMcpRevoked(ctx context.Context, sessionID uuid.UUID) error {
	return a.keys.SetItemWithExpiry(ctx, "agent-vault-mcp-revoked:"+sessionID.String(), managedMcpRevokedMarkerTTL, "1")
}

func (a agentVaultAppSignIns) EndSignIn(ctx context.Context, tokenSessionID, userID string) error {
	_, err := a.sessions.RevokeSession(ctx, usersessionmodels.Key{ID: tokenSessionID, UserID: userID})
	return err
}
