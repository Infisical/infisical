//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/finding/store"
	findingtest "github.com/infisical/api/internal/domain/secretscanning/finding/testing"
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

func (s seeder) DataSource(ctx context.Context, projectID, name, typ string) (uuid.UUID, error) {
	return s.insert(ctx, `INSERT INTO secret_scanning_data_sources (name, type, config, "projectId") VALUES (@name, @type, '{}', @projectId)`,
		pgx.NamedArgs{"name": name, "type": typ, "projectId": projectID})
}

func (s seeder) Resource(ctx context.Context, dataSourceID uuid.UUID, name string) (uuid.UUID, error) {
	return s.insert(ctx, `INSERT INTO secret_scanning_resources ("externalId", name, "dataSourceId") VALUES (@name, @name, @dataSourceId)`,
		pgx.NamedArgs{"name": name, "dataSourceId": dataSourceID})
}

func (s seeder) Scan(ctx context.Context, resourceID uuid.UUID) (uuid.UUID, error) {
	return s.insert(ctx, `INSERT INTO secret_scanning_scans (type, "resourceId") VALUES ('full-scan', @resourceId)`,
		pgx.NamedArgs{"resourceId": resourceID})
}

func (s seeder) Finding(ctx context.Context, f findingtest.FindingSeed) (uuid.UUID, error) {
	return s.insert(ctx, `INSERT INTO secret_scanning_findings (rule, severity, status, fingerprint, details, "scanId", "resourceId", "lastDetectedAt", "createdAt")
		VALUES (@rule, 'high', @status, gen_random_uuid()::text, @details, @scanId, @resourceId, @at, @at)`,
		pgx.NamedArgs{"rule": f.Rule, "status": f.Status, "details": f.Details, "scanId": f.ScanID, "resourceId": f.ResourceID, "at": f.LastDetectedAt})
}

func (s seeder) Location(ctx context.Context, l findingtest.LocationSeed) (uuid.UUID, error) {
	return s.insert(ctx, `INSERT INTO secret_scanning_finding_locations ("findingId", "resourceId", "scanId", fingerprint, rule, details, "createdAt")
		VALUES (@findingId, @resourceId, @scanId, @fingerprint, 'rule', '{}', @createdAt)`,
		pgx.NamedArgs{"findingId": l.FindingID, "resourceId": l.ResourceID, "scanId": l.ScanID, "fingerprint": l.Fingerprint, "createdAt": l.CreatedAt})
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	runner := pgtx.NewRunner(db, func(c pgtx.Conn) store.Store { return store.NewPostgres(c) })
	inTx := func(ctx context.Context, work func(context.Context, store.Store) error) error {
		return runner.Run(ctx, func(ctx context.Context, s store.Store, _ *pgtx.Tx) error { return work(ctx, s) })
	}
	findingtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{db}, func(t *testing.T) string { return pgtest.NewProject(t, db) }, inTx)
}
