package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/agentvault/allowedapps/models"
	"github.com/infisical/api/internal/platform/crypto/hashing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to %s", op).WithErrf("allowedapps.%s: %w", op, err)
}

func (s *postgres) FindByProjectID(ctx context.Context, projectID string) (*models.Config, error) {
	var raw []byte
	var allowOther bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT apps, "allowOtherApps" FROM agent_vault_allowed_app_configs WHERE "projectId" = @projectId`,
		pgx.NamedArgs{"projectId": projectID}).Scan(&raw, &allowOther)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("find agent vault allowed apps", err)
	}
	var apps map[string]any
	if json.Unmarshal(raw, &apps) != nil {
		apps = nil
	}
	return models.RestoreConfig(apps, allowOther), nil
}

func (s *postgres) Upsert(ctx context.Context, projectID string, config *models.Config) error {
	apps, err := json.Marshal(config.Apps())
	if err != nil {
		return dbErr("save agent vault allowed apps", err)
	}
	_, err = s.conn.Writer().Exec(ctx, `
		INSERT INTO agent_vault_allowed_app_configs ("projectId", apps, "allowOtherApps")
		VALUES (@projectId, @apps, @allowOtherApps)
		ON CONFLICT ("projectId") DO UPDATE SET apps = EXCLUDED.apps, "allowOtherApps" = EXCLUDED."allowOtherApps"`,
		pgx.NamedArgs{"projectId": projectID, "apps": apps, "allowOtherApps": config.AllowOtherApps()})
	if err != nil {
		return dbErr("save agent vault allowed apps", err)
	}
	return nil
}

func (s *postgres) LockProject(ctx context.Context, projectID string) error {
	if err := s.conn.LockID(ctx, hashing.PgAdvisoryLockHashText("agent-vault-allowed-apps:"+projectID)); err != nil {
		return dbErr("lock agent vault allowed apps", err)
	}
	return nil
}

// TODO(port): agent-vault-runtime — agent_vault_proxies and agent_vault_sessions belong to the runtime unit; these
// queries run in this save's transaction, as the TS DAL calls do.
func (s *postgres) LockMcpGatewaysForShare(ctx context.Context, projectID string) error {
	rows, err := s.conn.Writer().Query(ctx, `
		SELECT id FROM agent_vault_proxies WHERE "projectId" = @projectId AND type = 'mcp-gateway' ORDER BY id FOR SHARE`,
		pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return dbErr("lock agent vault MCP gateways in project", err)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return dbErr("lock agent vault MCP gateways in project", err)
	}
	return nil
}

const liveAppSession = `"projectId" = @projectId AND source = 'app' AND "revokedAt" IS NULL
	AND "userId" IS NOT NULL AND "oauthTokenSessionId" IS NOT NULL`

func (s *postgres) FindActiveAppClientIDs(ctx context.Context, projectID string) ([]string, error) {
	rows, err := s.conn.Writer().Query(ctx,
		`SELECT DISTINCT "oauthClientId" FROM agent_vault_sessions WHERE `+liveAppSession+` AND "oauthClientId" IS NOT NULL`,
		pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, dbErr("find connected apps in agent vault project", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, dbErr("find connected apps in agent vault project", err)
	}
	return ids, nil
}

func (s *postgres) RevokeActiveByClientIDs(ctx context.Context, projectID string, clientIDs []string, at time.Time) ([]string, error) {
	if len(clientIDs) == 0 {
		return []string{}, nil
	}
	rows, err := s.conn.Writer().Query(ctx,
		`UPDATE agent_vault_sessions SET "revokedAt" = @at WHERE `+liveAppSession+` AND "oauthClientId" = ANY(@clientIds) RETURNING id::text`,
		pgx.NamedArgs{"projectId": projectID, "clientIds": clientIDs, "at": at})
	if err != nil {
		return nil, dbErr("revoke apps' agent vault sessions", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, dbErr("revoke apps' agent vault sessions", err)
	}
	return ids, nil
}
