package store

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgresAppSessions struct {
	conn pgtx.Conn
}

// NewPostgresAppSessions returns the AppSessions backed by agent_vault_sessions.
func NewPostgresAppSessions(conn pgtx.Conn) AppSessions { return &postgresAppSessions{conn: conn} }

// RevokeActiveByMcpGateway revokes only the rows: resolve refuses them at once, and each app's next refresh is
// refused, which deletes its sign-in.
func (s *postgresAppSessions) RevokeActiveByMcpGateway(ctx context.Context, gatewayID uuid.UUID, at time.Time) (int, error) {
	tag, err := s.conn.Writer().Exec(ctx, `UPDATE agent_vault_sessions SET "revokedAt" = @at
		WHERE "mcpGatewayId" = @gatewayId AND source = 'app' AND "revokedAt" IS NULL
			AND "userId" IS NOT NULL AND "oauthTokenSessionId" IS NOT NULL`, pgx.NamedArgs{"gatewayId": gatewayID, "at": at})
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to revoke the MCP gateway's app sessions").WithErrf("mcpgateway.RevokeActiveByMcpGateway(gatewayId=%s): %w", gatewayID, err)
	}
	return int(tag.RowsAffected()), nil
}
