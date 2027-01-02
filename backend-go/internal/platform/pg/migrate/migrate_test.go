//go:build integration

package migrate_test

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/pg/migrate"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/schema"
)

// emptyDatabase creates a database with no schema on the test Postgres server.
func emptyDatabase(t *testing.T) *pgxpool.Pool {
	t.Helper()
	ctx := context.Background()
	server := pgtest.New(t).Primary()
	name := fmt.Sprintf("migrate_%d", time.Now().UnixNano())
	_, err := server.Exec(ctx, "CREATE DATABASE "+name)
	require.NoError(t, err)

	cfg := server.Config().Copy()
	cfg.ConnConfig.Database = name
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	require.NoError(t, err)
	t.Cleanup(func() {
		pool.Close()
		_, _ = server.Exec(ctx, "DROP DATABASE "+name+" WITH (FORCE)")
	})
	return pool
}

func options(db *pgxpool.Pool) *migrate.Options {
	return &migrate.Options{
		Logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		Application:    db,
		Baseline:       schema.Baseline(),
		KnexMigrations: schema.KnexMigrations(),
		Production:     true,
	}
}

func appliedNames(t *testing.T, db *pgxpool.Pool) []string {
	t.Helper()
	rows, err := db.Query(context.Background(), `SELECT name FROM public.infisical_migrations ORDER BY id`)
	require.NoError(t, err)
	defer rows.Close()
	var names []string
	for rows.Next() {
		var name string
		require.NoError(t, rows.Scan(&name))
		names = append(names, name)
	}
	require.NoError(t, rows.Err())
	return names
}

func tableCount(t *testing.T, db *pgxpool.Pool) int {
	t.Helper()
	var n int
	require.NoError(t, db.QueryRow(context.Background(),
		`SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'`).Scan(&n))
	return n
}

func TestRun_EmptyDatabaseGetsBundledSchema(t *testing.T) {
	ctx := context.Background()
	db := emptyDatabase(t)

	require.NoError(t, migrate.Run(ctx, options(db)))

	bundled := migrate.BundledNames(schema.KnexMigrations(), true)
	require.ElementsMatch(t, bundled, appliedNames(t, db))
	var superAdminExists bool
	require.NoError(t, db.QueryRow(ctx, `SELECT to_regclass('public.super_admin') IS NOT NULL`).Scan(&superAdminExists))
	require.True(t, superAdminExists)
	var knexLock, startupLock int
	require.NoError(t, db.QueryRow(ctx, `SELECT is_locked FROM public.infisical_migrations_lock`).Scan(&knexLock))
	require.NoError(t, db.QueryRow(ctx, `SELECT is_locked FROM public.infisical_migrations_startup_lock`).Scan(&startupLock))
	require.Zero(t, knexLock)
	require.Zero(t, startupLock)
	var searchPath string
	require.NoError(t, db.QueryRow(ctx, `SHOW search_path`).Scan(&searchPath))
	require.Contains(t, searchPath, "public")

	tables := tableCount(t, db)
	require.NoError(t, migrate.Run(ctx, options(db)), "a second boot finds the schema current")
	require.Equal(t, tables, tableCount(t, db))
}

func TestRun_InstancesBootingTogetherMigrateOnce(t *testing.T) {
	ctx := context.Background()
	db := emptyDatabase(t)

	var wg sync.WaitGroup
	errs := make([]error, 4)
	for i := range errs {
		wg.Go(func() { errs[i] = migrate.Run(ctx, options(db)) })
	}
	wg.Wait()

	for _, err := range errs {
		require.NoError(t, err)
	}
	require.Len(t, appliedNames(t, db), len(migrate.BundledNames(schema.KnexMigrations(), true)))
}

func TestRun_DevelopmentNamesAreRenamedInProduction(t *testing.T) {
	ctx := context.Background()
	db := emptyDatabase(t)
	dev := options(db)
	dev.Production = false
	require.NoError(t, migrate.Run(ctx, dev))
	require.Contains(t, appliedNames(t, db)[0], ".ts")

	require.NoError(t, migrate.Run(ctx, options(db)))

	require.ElementsMatch(t, migrate.BundledNames(schema.KnexMigrations(), true), appliedNames(t, db))
}

func TestRun_AheadDatabaseBoots(t *testing.T) {
	ctx := context.Background()
	db := emptyDatabase(t)
	require.NoError(t, migrate.Run(ctx, options(db)))
	_, err := db.Exec(ctx, `INSERT INTO public.infisical_migrations (name, batch, migration_time) VALUES ('29990101000000_future.mjs', 2, now())`)
	require.NoError(t, err)
	before := appliedNames(t, db)

	require.NoError(t, migrate.Run(ctx, options(db)))

	require.Equal(t, before, appliedNames(t, db))
}

func TestRun_PartlyMigratedDatabaseIsRefused(t *testing.T) {
	ctx := context.Background()
	db := emptyDatabase(t)
	require.NoError(t, migrate.Run(ctx, options(db)))
	_, err := db.Exec(ctx, `DELETE FROM public.infisical_migrations WHERE id = (SELECT max(id) FROM public.infisical_migrations)`)
	require.NoError(t, err)
	before, tables := appliedNames(t, db), tableCount(t, db)

	err = migrate.Run(ctx, options(db))

	require.ErrorIs(t, err, migrate.ErrIncrementalMigration)
	require.Equal(t, before, appliedNames(t, db))
	require.Equal(t, tables, tableCount(t, db))
}

func TestRun_ForkedHistoryIsRefused(t *testing.T) {
	ctx := context.Background()
	db := emptyDatabase(t)
	require.NoError(t, migrate.Run(ctx, options(db)))
	_, err := db.Exec(ctx, `UPDATE public.infisical_migrations SET name = '29990101000000_future.mjs' WHERE id = (SELECT max(id) FROM public.infisical_migrations)`)
	require.NoError(t, err)
	before := appliedNames(t, db)

	err = migrate.Run(ctx, options(db))

	require.ErrorContains(t, err, "Database migration history does not match this image [database=application] [imageVersion=development].")
	require.ErrorContains(t, err, "29990101000000_future.mjs")
	require.Equal(t, before, appliedNames(t, db))
}

func TestRun_EmptyAuditLogDatabaseGetsBundledSchema(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	opts.AuditLog = emptyDatabase(t)

	require.NoError(t, migrate.Run(ctx, opts))

	bundled := migrate.BundledNames(schema.KnexMigrations(), true)
	require.ElementsMatch(t, bundled, appliedNames(t, opts.AuditLog))
	require.ElementsMatch(t, bundled, appliedNames(t, opts.Application))
	require.Equal(t, tableCount(t, opts.Application), tableCount(t, opts.AuditLog))
}

func TestRun_PartlyMigratedAuditLogDatabaseIsRefused(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	auditLog := emptyDatabase(t)
	require.NoError(t, migrate.Run(ctx, options(auditLog)))
	_, err := auditLog.Exec(ctx, `DELETE FROM public.infisical_migrations WHERE id = (SELECT max(id) FROM public.infisical_migrations)`)
	require.NoError(t, err)
	opts.AuditLog = auditLog
	before := appliedNames(t, auditLog)

	err = migrate.Run(ctx, opts)

	require.ErrorIs(t, err, migrate.ErrIncrementalMigration)
	require.Equal(t, before, appliedNames(t, auditLog))
	require.Zero(t, tableCount(t, opts.Application))
}

func TestRun_PartlyMigratedApplicationLeavesAuditLogDatabaseUntouched(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	require.NoError(t, migrate.Run(ctx, opts))
	_, err := opts.Application.Exec(ctx, `DELETE FROM public.infisical_migrations WHERE id = (SELECT max(id) FROM public.infisical_migrations)`)
	require.NoError(t, err)
	opts.AuditLog = emptyDatabase(t)

	err = migrate.Run(ctx, opts)

	require.ErrorIs(t, err, migrate.ErrIncrementalMigration)
	require.Zero(t, tableCount(t, opts.AuditLog))
}

func TestRun_WorkerOnlyInstanceDoesNotMigrate(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	opts.WorkerOnly = true

	require.NoError(t, migrate.Run(ctx, opts))

	require.Zero(t, tableCount(t, opts.Application))
}

func TestRun_WorkerOnlyInstanceRefusesForkedHistory(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	require.NoError(t, migrate.Run(ctx, opts))
	_, err := opts.Application.Exec(ctx, `UPDATE public.infisical_migrations SET name = '29990101000000_future.mjs' WHERE id = (SELECT max(id) FROM public.infisical_migrations)`)
	require.NoError(t, err)
	opts.WorkerOnly = true

	err = migrate.Run(ctx, opts)

	require.ErrorContains(t, err, "Database migration history does not match this image")
}

// holdStartupLock marks the startup lock as held by another instance whose last heartbeat was `age` ago.
func holdStartupLock(t *testing.T, db *pgxpool.Pool, age time.Duration) {
	t.Helper()
	ctx := context.Background()
	_, err := db.Exec(ctx, `
		CREATE TABLE public.infisical_migrations_startup_lock (
			index serial PRIMARY KEY, is_locked integer, session_id varchar(255), node varchar(255), heartbeat_updated_at timestamptz)`)
	require.NoError(t, err)
	_, err = db.Exec(ctx, `
		INSERT INTO public.infisical_migrations_startup_lock (is_locked, session_id, node, heartbeat_updated_at)
		VALUES (1, 'other-session', 'other-node', NOW() - $1 * INTERVAL '1 millisecond')`, age.Milliseconds())
	require.NoError(t, err)
}

func TestRun_WaitsForInstanceHoldingStartupLock(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	holdStartupLock(t, opts.Application, 0)
	opts.StartupLock = migrate.LockTiming{AcquireTimeout: 300 * time.Millisecond, Heartbeat: time.Minute, RetryDelay: 50 * time.Millisecond}

	err := migrate.Run(ctx, opts)

	require.ErrorContains(t, err, "Failed to acquire startup lock within 300ms timeout")
	require.ErrorContains(t, err, "Another instance may be running migrations.")
	require.Equal(t, 1, tableCount(t, opts.Application), "only the lock table exists")
	var session string
	require.NoError(t, opts.Application.QueryRow(ctx, `SELECT session_id FROM public.infisical_migrations_startup_lock`).Scan(&session))
	require.Equal(t, "other-session", session)
}

func TestRun_TakesOverStartupLockOfCrashedInstance(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	holdStartupLock(t, opts.Application, 16*time.Second)

	require.NoError(t, migrate.Run(ctx, opts))

	require.NotEmpty(t, appliedNames(t, opts.Application))
	var locked int
	var session *string
	require.NoError(t, opts.Application.QueryRow(ctx, `SELECT is_locked, session_id FROM public.infisical_migrations_startup_lock`).Scan(&locked, &session))
	require.Zero(t, locked)
	require.Nil(t, session)
}

func TestRun_MigratesOnceStartupLockIsReleased(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	holdStartupLock(t, opts.Application, 0)
	opts.StartupLock = migrate.LockTiming{RetryDelay: 50 * time.Millisecond}

	done := make(chan error, 1)
	go func() { done <- migrate.Run(ctx, opts) }()
	time.Sleep(200 * time.Millisecond)
	_, err := opts.Application.Exec(ctx, `UPDATE public.infisical_migrations_startup_lock SET is_locked = 0, session_id = NULL, node = NULL, heartbeat_updated_at = NULL`)
	require.NoError(t, err)

	require.NoError(t, <-done)
	require.NotEmpty(t, appliedNames(t, opts.Application))
}

func viewCount(t *testing.T, db *pgxpool.Pool) int {
	t.Helper()
	var n int
	require.NoError(t, db.QueryRow(context.Background(),
		`SELECT count(*) FROM information_schema.views WHERE table_schema = 'analytics'`).Scan(&n))
	return n
}

func TestRun_SanitizedSchemaIsCreatedAfterMigrating(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	opts.GenerateSanitizedSchema = true
	opts.FailOnSanitizedSchemaError = true

	require.NoError(t, migrate.Run(ctx, opts))

	views := viewCount(t, opts.Application)
	require.Positive(t, views)
	var columns []string
	rows, err := opts.Application.Query(ctx, `SELECT column_name FROM information_schema.columns WHERE table_schema = 'analytics' AND table_name = 'users'`)
	require.NoError(t, err)
	columns, err = pgx.CollectRows(rows, pgx.RowTo[string])
	require.NoError(t, err)
	require.Contains(t, columns, "id")
	require.NotContains(t, columns, "hashedPassword")

	require.NoError(t, migrate.Run(ctx, opts), "a boot with nothing pending recreates the views")
	require.Equal(t, views, viewCount(t, opts.Application))
}

func TestRun_SanitizedSchemaGrantsRole(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	role := fmt.Sprintf("analyst_%d", time.Now().UnixNano())
	_, err := opts.Application.Exec(ctx, "CREATE ROLE "+role)
	require.NoError(t, err)
	t.Cleanup(func() {
		_, _ = opts.Application.Exec(ctx, "DROP OWNED BY "+role)
		_, _ = opts.Application.Exec(ctx, "DROP ROLE "+role)
	})
	opts.GenerateSanitizedSchema = true
	opts.SanitizedSchemaRole = role
	opts.FailOnSanitizedSchemaError = true

	require.NoError(t, migrate.Run(ctx, opts))

	var canRead bool
	require.NoError(t, opts.Application.QueryRow(ctx, `SELECT has_table_privilege($1, 'analytics.users', 'SELECT')`, role).Scan(&canRead))
	require.True(t, canRead)
}

func TestRun_SanitizedSchemaFailureStopsBootOnlyWhenAsked(t *testing.T) {
	ctx := context.Background()
	opts := options(emptyDatabase(t))
	opts.GenerateSanitizedSchema = true
	opts.SanitizedSchemaRole = "no role; DROP"
	require.NoError(t, migrate.Run(ctx, opts), "not fatal without FAIL_ON_SANITIZED_SCHEMA_ERROR")
	before := viewCount(t, opts.Application)

	opts.FailOnSanitizedSchemaError = true
	err := migrate.Run(ctx, opts)

	require.ErrorContains(t, err, "SANITIZED_SCHEMA_SECURITY_VIOLATION: Invalid role name.")
	require.Equal(t, before, viewCount(t, opts.Application), "the failed recreation is rolled back with its drop")
}
