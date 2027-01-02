package store

import (
	"context"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Locks are the gateway domain's transaction-scoped advisory locks. The ids are frozen: the
// TypeScript backend takes the same ones (gateway-locks.ts), so a CA is never created twice
// while both backends run.
type Locks interface {
	InstanceRelayCAInit(ctx context.Context) error
	OrgGatewayCAInit(ctx context.Context, orgID string) error
	OrgRelayCAInit(ctx context.Context, orgID string) error
	PamSessionKey(ctx context.Context, gatewayID string) error
	CreateGateway(ctx context.Context, orgID string) error
}

type postgresLocks struct{ conn pgtx.Conn }

// NewPostgresLocks returns Locks on conn, which must be a transaction's connection: a lock taken
// outside one is released at once.
func NewPostgresLocks(conn pgtx.Conn) Locks { return &postgresLocks{conn: conn} }

func (l *postgresLocks) acquire(ctx context.Context, name string) error {
	id := keystore.AdvisoryLockHashText(name)
	if _, err := l.conn.Writer().Exec(ctx, "SELECT pg_advisory_xact_lock($1)", id); err != nil {
		return errutil.DatabaseErr("Failed to acquire gateway lock").WithErrf("gateway.Locks(%s): %w", name, err)
	}
	return nil
}

func (l *postgresLocks) InstanceRelayCAInit(ctx context.Context) error {
	return l.acquire(ctx, "instance-relay-config-init")
}

func (l *postgresLocks) OrgGatewayCAInit(ctx context.Context, orgID string) error {
	return l.acquire(ctx, "org-gateway-v2-init:"+orgID)
}

func (l *postgresLocks) OrgRelayCAInit(ctx context.Context, orgID string) error {
	return l.acquire(ctx, "org-relay-config-init:"+orgID)
}

func (l *postgresLocks) PamSessionKey(ctx context.Context, gatewayID string) error {
	return l.acquire(ctx, "gateway-pam-session-key:"+gatewayID)
}

func (l *postgresLocks) CreateGateway(ctx context.Context, orgID string) error {
	return l.acquire(ctx, "create-gateway:"+orgID)
}
