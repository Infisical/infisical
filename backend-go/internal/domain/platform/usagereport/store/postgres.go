package store

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/usagereport/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store that counts rows of the users, identities, projects, secret, secret
// sync, dynamic secret and secret rotation tables.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func (s *postgres) Usage(ctx context.Context) (*models.Usage, error) {
	db := s.conn.Reader(pgtx.Replica)
	usage := &models.Usage{}

	err := db.QueryRow(ctx, `
		SELECT COUNT(*), COUNT(CASE WHEN "superAdmin" = true THEN 1 END) FROM users WHERE "isGhost" = false
	`).Scan(&usage.TotalUsers, &usage.AdminUsers)
	if err != nil {
		return nil, failed("count users", err)
	}
	usage.UsersByAuthMethod, err = counts(ctx, db, `
		SELECT unnest("authMethods") AS name, COUNT(*) AS count FROM users
		WHERE "isGhost" = false AND "authMethods" IS NOT NULL GROUP BY unnest("authMethods")
	`)
	if err != nil {
		return nil, failed("count users by auth method", err)
	}

	usage.IdentitiesByAuthMethod, err = counts(ctx, db, `
		SELECT "authMethod" AS name, COUNT(*) AS count FROM identities WHERE "authMethod" IS NOT NULL GROUP BY "authMethod"
	`)
	if err != nil {
		return nil, failed("count identities by auth method", err)
	}

	usage.ProjectsByType, err = counts(ctx, db, `SELECT type AS name, COUNT(*) AS count FROM projects GROUP BY type`)
	if err != nil {
		return nil, failed("count projects by type", err)
	}
	for _, projects := range usage.ProjectsByType {
		usage.TotalProjects += projects.Count
	}

	rows, err := db.Query(ctx, `
		SELECT COUNT(s.id) FROM secrets_v2 s
		LEFT JOIN secret_folders sf ON s."folderId" = sf.id
		LEFT JOIN project_environments e ON sf."envId" = e.id AND e."deleteAfter" IS NULL
		LEFT JOIN projects p ON e."projectId" = p.id
		WHERE p.type = 'secret-manager' AND p.id IS NOT NULL
		GROUP BY p.id
	`)
	if err != nil {
		return nil, failed("count secrets per project", err)
	}
	usage.SecretsPerProject, err = pgx.CollectRows(rows, pgx.RowTo[int])
	if err != nil {
		return nil, failed("count secrets per project", err)
	}

	totals := []struct {
		table string
		into  *int
	}{
		{"identities", &usage.TotalIdentities},
		{"secrets_v2", &usage.TotalSecrets},
		{"secret_syncs", &usage.TotalSecretSyncs},
		{"dynamic_secrets", &usage.TotalDynamicSecrets},
		{"secret_rotations_v2", &usage.TotalSecretRotations},
	}
	for _, total := range totals {
		if err := db.QueryRow(ctx, `SELECT COUNT(*) FROM `+total.table).Scan(total.into); err != nil {
			return nil, failed("count "+total.table, err)
		}
	}
	return usage, nil
}

func counts(ctx context.Context, db pg.Querier, query string) ([]models.Count, error) {
	rows, err := db.Query(ctx, query)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Count, error) {
		var count models.Count
		err := row.Scan(&count.Name, &count.Count)
		return count, err
	})
}

func failed(op string, err error) error {
	return errutil.DatabaseErr("Failed to read usage metrics").WithErrf("usagereport store: %s: %w", op, err)
}
