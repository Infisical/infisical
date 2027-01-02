//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/store"
	datasourcetest "github.com/infisical/api/internal/domain/secretscanning/datasource/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct{ db pg.DB }

func (s seeder) insert(ctx context.Context, sql string, args pgx.NamedArgs) (uuid.UUID, error) {
	var id uuid.UUID
	err := pgtx.PoolConn(s.db).Writer().QueryRow(ctx, sql+" RETURNING id", args).Scan(&id)
	return id, err
}

func (s seeder) Connection(ctx context.Context, projectID, app, name string) (uuid.UUID, error) {
	return s.insert(ctx, `INSERT INTO app_connections (name, app, method, "encryptedCredentials", "orgId")
		SELECT @name, @app, 'oauth', '\x00', "orgId" FROM projects WHERE id = @projectId`,
		pgx.NamedArgs{"name": name, "app": app, "projectId": projectID})
}

func (s seeder) DataSource(ctx context.Context, d datasourcetest.DataSourceSeed) (uuid.UUID, error) {
	var credentials []byte
	if d.HasCredentials {
		credentials = []byte{1}
	}
	return s.insert(ctx, `INSERT INTO secret_scanning_data_sources (name, type, config, "connectionId", "projectId", "encryptedCredentials")
		VALUES (@name, @type, @config, @connectionId, @projectId, @credentials)`,
		pgx.NamedArgs{"name": d.Name, "type": string(d.Type), "config": d.Config, "connectionId": d.ConnectionID, "projectId": d.ProjectID,
			"credentials": credentials})
}

func (s seeder) Resource(ctx context.Context, dataSourceID uuid.UUID, name string) (uuid.UUID, error) {
	return s.insert(ctx, `INSERT INTO secret_scanning_resources ("externalId", name, "dataSourceId") VALUES (@name, @name, @dataSourceId)`,
		pgx.NamedArgs{"name": name, "dataSourceId": dataSourceID})
}

func (s seeder) Scan(ctx context.Context, sc datasourcetest.ScanSeed) (uuid.UUID, error) {
	return s.insert(ctx, `INSERT INTO secret_scanning_scans (type, status, "statusMessage", "resourceId", "createdAt", "startedAt")
		VALUES ('full-scan', @status, @message, @resourceId, @createdAt, @startedAt)`,
		pgx.NamedArgs{"status": sc.Status, "message": sc.StatusMessage, "resourceId": sc.ResourceID, "createdAt": sc.CreatedAt, "startedAt": sc.StartedAt})
}

func (s seeder) Finding(ctx context.Context, f datasourcetest.FindingSeed) error {
	id, err := s.insert(ctx, `INSERT INTO secret_scanning_findings (rule, severity, status, fingerprint, details, "scanId", "resourceId")
		VALUES ('rule', 'high', @status, gen_random_uuid()::text, '{}', @scanId, @resourceId)`,
		pgx.NamedArgs{"status": f.Status, "scanId": f.ScanID, "resourceId": f.ResourceID})
	if err != nil {
		return err
	}
	for _, r := range f.LocatedIn {
		if _, err := s.insert(ctx, `INSERT INTO secret_scanning_finding_locations ("findingId", "resourceId", "scanId", fingerprint, rule, details)
			VALUES (@findingId, @resourceId, @scanId, gen_random_uuid()::text, 'rule', '{}')`,
			pgx.NamedArgs{"findingId": id, "resourceId": r, "scanId": f.ScanID}); err != nil {
			return err
		}
	}
	return nil
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	datasourcetest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), pgtx.NewRunner(db, func(c pgtx.Conn) store.Store { return store.NewPostgres(c) }), seeder{db}, func(t *testing.T) string { return pgtest.NewProject(t, db) })
}
