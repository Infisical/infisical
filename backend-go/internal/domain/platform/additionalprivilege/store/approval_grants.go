package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type ApprovalGrants struct{ runner pgtx.Runner[pgtx.Conn] }

func NewApprovalGrants(db pg.DB) *ApprovalGrants {
	return &ApprovalGrants{runner: pgtx.NewRunner(db, func(conn pgtx.Conn) pgtx.Conn { return conn })}
}

func (s *ApprovalGrants) CloseDeletedPrivilegeGrants(ctx context.Context, tx *pgtx.Tx, ids []uuid.UUID) error {
	if len(ids) == 0 {
		return nil
	}
	// TODO(port): approvals — delegate to the lifecycle service in the privilege deletion transaction.
	return s.runner.Within(tx).Run(ctx, func(ctx context.Context, conn pgtx.Conn, _ *pgtx.Tx) error {
		_, err := conn.Writer().Exec(ctx, `UPDATE approval_request_grants SET status='revoked', "revokedAt"=now()
 WHERE id=ANY(@ids) AND status='active'`, pgx.NamedArgs{"ids": ids})
		if err != nil {
			return errutil.DatabaseErr("Revoke approval grants").WithErr(err)
		}
		return nil
	})
}
