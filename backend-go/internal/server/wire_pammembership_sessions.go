package server

import (
	"context"
	"errors"
	"io"
	"os"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	pampermissionmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	pampermissionservice "github.com/infisical/api/internal/domain/pam/permission/service"
	pampermissionstore "github.com/infisical/api/internal/domain/pam/permission/store"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	"github.com/infisical/api/internal/domain/platform/gateway/tunnel"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/eventbus"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// pamSessionRevocations terminates, inside the membership transaction, the live PAM sessions whose actor no longer
// has launch access on the session's account. It reads through the transaction so it sees the revocation it follows,
// and a rollback of the membership change undoes the terminations; only the gateway signals wait for the commit.
// TODO(port): pam-sessions. Spec: terminatePamSessionsWithoutLaunchAccess (pam-session-access-fns.ts); move this to
// the PAM session service once it is on the base branch.
type pamSessionRevocations struct {
	w      *Wiring
	stores pgtx.Runner[pamSessionRevocationStores]
}

type pamSessionRevocationStores struct {
	sessions    pamLiveSessions
	permissions *pampermissionservice.Service
}

func newPamSessionRevocations(w *Wiring) pamSessionRevocations {
	return pamSessionRevocations{w: w, stores: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pamSessionRevocationStores {
		return pamSessionRevocationStores{
			sessions:    pamLiveSessions{conn: c},
			permissions: pampermissionservice.New(&pampermissionservice.Deps{Store: pampermissionstore.NewPostgres(c)}),
		}
	})}
}

func (r pamSessionRevocations) CloseLosingAccess(ctx context.Context, tx *pgtx.Tx, projectID string, by uuid.UUID, userIDs, identityIDs []uuid.UUID) error {
	return r.stores.Within(tx).Run(ctx, func(ctx context.Context, st pamSessionRevocationStores, tx *pgtx.Tx) error {
		sessions, err := st.sessions.Live(ctx, projectID, userIDs, identityIDs)
		if err != nil || len(sessions) == 0 {
			return err
		}
		actors := []pampermissionmodels.Actor{}
		seen := map[string]bool{}
		for _, s := range sessions {
			if !seen[s.actor.Key()] {
				seen[s.actor.Key()] = true
				actors = append(actors, s.actor)
			}
		}
		launchable, err := st.permissions.ResourceIDsWithActionsForActors(ctx, actors, projectID,
			pampermissionmodels.ActionFilter{AllOf: []pampermissionmodels.Action{pampermissionmodels.ActionLaunchSessions}})
		if err != nil {
			return err
		}
		var revoked []pamLiveSession
		for i := range sessions {
			if !sessions[i].launchableWith(launchable[sessions[i].actor.Key()]) {
				revoked = append(revoked, sessions[i])
			}
		}
		if len(revoked) == 0 {
			return nil
		}
		email, err := st.sessions.UserEmail(ctx, by)
		if err != nil {
			return err
		}
		if err := st.sessions.Terminate(ctx, revoked); err != nil {
			return err
		}
		tx.AfterCommit(func(ctx context.Context) {
			for i := range revoked {
				r.publishTerminated(ctx, revoked[i].id)
				if revoked[i].gatewayID != nil {
					r.signalGateway(ctx, &revoked[i], by, email)
				}
			}
		})
		return nil
	})
}

// publishTerminated is not awaited, so a stalled Redis cannot delay the gateway signal that follows.
func (r pamSessionRevocations) publishTerminated(ctx context.Context, sessionID uuid.UUID) {
	bus := Resolve[*eventbus.Bus](r.w, ProvidedEventBus)
	ctx = context.WithoutCancel(ctx)
	go func() {
		if err := bus.Publish(ctx, eventbus.PamSessionTerminated, map[string]string{"sessionId": sessionID.String()}); err != nil {
			r.w.Logger.ErrorContext(ctx, "Failed to publish PAM session termination", "sessionId", sessionID, "error", err)
		}
	}()
}

// pamCancellationFlushTimeout bounds how long the cancellation tunnel waits for the gateway to close it.
const pamCancellationFlushTimeout = 5 * time.Second

// signalGateway opens a tunnel with the cancellation ALPN; the connection itself is the signal. Best effort.
func (r pamSessionRevocations) signalGateway(ctx context.Context, s *pamLiveSession, by uuid.UUID, email string) {
	connections := Resolve[*gatewayservice.ConnectionService](r.w, GatewayConnectionServiceName)
	tunnels := Resolve[*tunnel.Client](r.w, GatewayTunnelClientName)
	logger := r.w.Logger.With("sessionId", s.id, "gatewayId", *s.gatewayID)
	ctx = context.WithoutCancel(ctx)
	go func() {
		details, err := connections.PAMConnectionDetails(ctx, gatewayservice.PAMTarget{
			GatewayID: s.gatewayID.String(), SessionID: s.id.String(), AccountType: s.accountType,
			Host: "0.0.0.0", Port: 0, ClientSupportsDirect: true,
			Actor: gatewayservice.PAMActor{Type: string(auth.ActorTypeUser), ID: by.String(), Name: email},
		})
		if err != nil || details == nil {
			logger.ErrorContext(ctx, "Failed to get gateway connection details for PAM session termination", "error", err)
			return
		}
		conn, err := tunnels.Dial(ctx, details.Target(), tunnel.Options{Protocol: tunnel.ProtocolPAMSessionCancellation})
		if err != nil {
			logger.ErrorContext(ctx, "PAM session termination signal failed (best-effort)", "error", err)
			return
		}
		defer func() {
			if err := conn.Close(); err != nil {
				logger.DebugContext(ctx, "Closing PAM session termination tunnel failed", "error", err)
			}
		}()
		if err := conn.SetReadDeadline(time.Now().Add(pamCancellationFlushTimeout)); err != nil {
			logger.ErrorContext(ctx, "PAM session termination signal failed (best-effort)", "error", err)
			return
		}
		// The gateway closes the tunnel once it has canceled the session; a timeout just ends the wait.
		if _, err := io.Copy(io.Discard, conn); err != nil && !errors.Is(err, os.ErrDeadlineExceeded) {
			logger.DebugContext(ctx, "PAM session termination tunnel ended with an error", "error", err)
		}
	}()
}

type pamLiveSession struct {
	id          uuid.UUID
	actor       pampermissionmodels.Actor
	accountID   uuid.UUID
	folderID    *uuid.UUID
	gatewayID   *uuid.UUID
	accountType string
}

// launchableWith mirrors checkAccountAccess: the account's folder or the account itself grants the action.
func (s *pamLiveSession) launchableWith(ids pampermissionservice.ResourceIDs) bool {
	for _, id := range ids.AccountIDs {
		if id == s.accountID.String() {
			return true
		}
	}
	if s.folderID == nil {
		return false
	}
	for _, id := range ids.FolderIDs {
		if id == s.folderID.String() {
			return true
		}
	}
	return false
}

// pamLiveSessions reads and ends PAM sessions.
// TODO(port): pam-sessions, users. Replace with the PAM session and user stores once they are on the base branch.
type pamLiveSessions struct{ conn pgtx.Conn }

// Live skips sessions whose account is gone: the account delete path terminated those already.
func (p pamLiveSessions) Live(ctx context.Context, projectID string, userIDs, identityIDs []uuid.UUID) ([]pamLiveSession, error) {
	// Read in the transaction: the check must see the membership change it follows.
	rows, err := p.conn.Reader(pgtx.Primary).Query(ctx, `SELECT s.id, s."userId", s."identityId", s."accountId", a."folderId", s."gatewayId", s."accountType"
FROM pam_sessions s JOIN pam_accounts a ON a.id = s."accountId" AND a."projectId" = s."projectId"
WHERE s."projectId" = @projectId AND s.status IN ('active', 'starting')
  AND (s."userId" = ANY(@userIds) OR s."identityId" = ANY(@identityIds))
ORDER BY s."createdAt"`, pgx.NamedArgs{"projectId": projectID, "userIds": userIDs, "identityIds": identityIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find PAM sessions").WithErrf("pamLiveSessions.Live(project=%s): %w", projectID, err)
	}
	defer rows.Close()
	var out []pamLiveSession
	for rows.Next() {
		var s pamLiveSession
		var userID, identityID *uuid.UUID
		if err := rows.Scan(&s.id, &userID, &identityID, &s.accountID, &s.folderID, &s.gatewayID, &s.accountType); err != nil {
			return nil, errutil.DatabaseErr("Failed to find PAM sessions").WithErrf("pamLiveSessions.Live: %w", err)
		}
		switch {
		case identityID != nil:
			s.actor = pampermissionmodels.Actor{Kind: pampermissionmodels.ActorIdentity, ID: *identityID}
		case userID != nil:
			s.actor = pampermissionmodels.Actor{Kind: pampermissionmodels.ActorUser, ID: *userID}
		default:
			continue
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func (p pamLiveSessions) Terminate(ctx context.Context, sessions []pamLiveSession) error {
	ids := make([]uuid.UUID, 0, len(sessions))
	for _, s := range sessions {
		ids = append(ids, s.id)
	}
	_, err := p.conn.Writer().Exec(ctx, `UPDATE pam_sessions SET status = 'terminated', "endedAt" = now()
WHERE id = ANY(@ids) AND status IN ('active', 'starting')`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return errutil.DatabaseErr("Failed to terminate PAM sessions").WithErrf("pamLiveSessions.Terminate: %w", err)
	}
	return nil
}

// UserEmail is empty when the principal is not a user (an identity changed the membership).
func (p pamLiveSessions) UserEmail(ctx context.Context, userID uuid.UUID) (string, error) {
	var email *string
	err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, userID).Scan(&email)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && email == nil) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find user").WithErrf("pamLiveSessions.UserEmail(%s): %w", userID, err)
	}
	return *email, nil
}
