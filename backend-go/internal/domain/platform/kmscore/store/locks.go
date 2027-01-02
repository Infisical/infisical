package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const rootKeyLockID = 2025

// LockID ports pgAdvisoryLockHashText (backend/src/lib/crypto/hashtext.ts).
// It is not Postgres' hashtext, and the result is frozen.
func LockID(text string) int64 {
	var result uint32
	for i := 0; i < len(text); i++ {
		result = ((result << 5) + result) ^ uint32(text[i])
	}
	signed := int64(int32(result))
	if signed < 0 {
		signed = -signed
	}
	return signed % (1 << 31)
}

type postgresLocks struct {
	conn pgtx.Conn
}

// NewPostgresLocks returns Locks on conn, which must be a transaction's
// connection: pg_advisory_xact_lock taken outside one is released at once.
func NewPostgresLocks(conn pgtx.Conn) Locks { return &postgresLocks{conn: conn} }

func (l *postgresLocks) acquire(ctx context.Context, id int64) error {
	if _, err := l.conn.Writer().Exec(ctx, "SELECT pg_advisory_xact_lock($1)", id); err != nil {
		return errutil.DatabaseErr("Failed to acquire KMS lock").WithErrf("kmscore.Locks(%d): %w", id, err)
	}
	return nil
}

func (l *postgresLocks) RootKey(ctx context.Context) error { return l.acquire(ctx, rootKeyLockID) }

func (l *postgresLocks) OrgKey(ctx context.Context, orgID uuid.UUID) error {
	return l.acquire(ctx, LockID("kms-org-key:"+orgID.String()))
}

func (l *postgresLocks) OrgDataKey(ctx context.Context, orgID uuid.UUID) error {
	return l.acquire(ctx, LockID("kms-org-data-key:"+orgID.String()))
}

func (l *postgresLocks) ProjectKey(ctx context.Context, projectID string) error {
	return l.acquire(ctx, LockID("kms-project-key:"+projectID))
}

func (l *postgresLocks) ProjectDataKey(ctx context.Context, projectID string) error {
	return l.acquire(ctx, LockID("kms-project-data-key:"+projectID))
}
