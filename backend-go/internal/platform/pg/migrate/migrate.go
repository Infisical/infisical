package migrate

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	migrationTable   = "infisical_migrations"
	lockTable        = migrationTable + "_lock"
	startupLockTable = migrationTable + "_startup_lock"

	// bootUpMigrationLock is PgSqlLock.BootUpMigration, which the TypeScript backend
	// also takes before it initializes the migration tables.
	bootUpMigrationLock int64 = 2023
)

// ErrIncrementalMigration means the database is migrated up to an older release.
// Knex migrations are TypeScript and cannot be run by this binary.
var ErrIncrementalMigration = errors.New("migrate: this image cannot apply individual migrations to a partly migrated database; start the TypeScript Infisical image of this release once so it applies them, then start this image again")

// ErrSanitizedSchema means GENERATE_SANITIZED_SCHEMA is set, which is not ported.
var ErrSanitizedSchema = errors.New("migrate: sanitized schema generation (GENERATE_SANITIZED_SCHEMA) is not implemented in this image")

// Options configure Run.
type Options struct {
	Logger *slog.Logger
	// Application is the primary of the application database.
	Application *pgxpool.Pool
	// AuditLog is the primary of the dedicated audit log database, nil when there is none.
	AuditLog *pgxpool.Pool
	// Baseline and KnexMigrations are the embedded schema dump and its bookkeeping (pg/schema).
	Baseline       string
	KnexMigrations string
	// Production is NODE_ENV=production: migration names are recorded as ".mjs".
	Production      bool
	PlatformVersion string
	// GenerateSanitizedSchema and FailOnSanitizedSchemaError are the env vars of the same name.
	GenerateSanitizedSchema    bool
	FailOnSanitizedSchemaError bool
}

// Run brings the application database to the bundled schema before the server
// starts, following runMigrations in the TypeScript backend:
//   - ahead (a newer image migrated it): warn and boot;
//   - current: boot;
//   - invalid (forked history): fail;
//   - behind: create the whole schema when nothing was ever applied, otherwise
//     fail with ErrIncrementalMigration.
func Run(ctx context.Context, opts *Options) error {
	bundled := BundledNames(opts.KnexMigrations, opts.Production)
	imageVersion := imageVersionTag(opts.PlatformVersion)

	if opts.Production {
		for _, db := range []*pgxpool.Pool{opts.Application, opts.AuditLog} {
			if db == nil {
				continue
			}
			if err := renameDevMigrationNames(ctx, db); err != nil {
				return err
			}
		}
	}

	state, err := bootState(ctx, opts.Application, bundled)
	if err != nil {
		return err
	}
	switch state.Direction {
	case DirectionAhead:
		logUnknownApplied(ctx, opts.Logger, "application", imageVersion, state.UnknownApplied)
		return nil
	case DirectionCurrent:
		opts.Logger.InfoContext(ctx, "No migrations pending: Skipping migration process.")
		return sanitizedSchema(ctx, opts)
	case DirectionInvalid:
		return invalidHistoryError("application", imageVersion, state)
	case DirectionBehind:
	}

	if opts.AuditLog != nil {
		if err := checkAuditLogDB(ctx, opts, bundled, imageVersion); err != nil {
			return err
		}
	}

	opts.Logger.InfoContext(ctx, "Running application migrations.")
	if err := createSchema(ctx, opts, bundled, imageVersion); err != nil {
		return err
	}
	opts.Logger.InfoContext(ctx, "Finished application migrations.")
	return sanitizedSchema(ctx, opts)
}

// checkAuditLogDB boots only against an audit log database that needs no
// migration: its schema is a subset the bundled baseline does not describe.
func checkAuditLogDB(ctx context.Context, opts *Options, bundled []string, imageVersion string) error {
	state, err := bootState(ctx, opts.AuditLog, bundled)
	if err != nil {
		return err
	}
	switch state.Direction {
	case DirectionAhead:
		logUnknownApplied(ctx, opts.Logger, "audit-log", imageVersion, state.UnknownApplied)
	case DirectionCurrent:
		opts.Logger.InfoContext(ctx, "No audit log migrations pending: Skipping migration process.")
	case DirectionInvalid:
		return invalidHistoryError("audit-log", imageVersion, state)
	case DirectionBehind:
		return fmt.Errorf("audit log database has %d pending migrations: %w", len(state.Pending), ErrIncrementalMigration)
	}
	return nil
}

// createSchema applies the bundled schema to a database no migration ever ran
// on. Instances booting together queue on the advisory lock; the ones that
// waited find the schema current.
func createSchema(ctx context.Context, opts *Options, bundled []string, imageVersion string) error {
	// pg_dump scripts change session settings (search_path among them), so they run on a connection that is not pooled.
	conn, err := pgx.ConnectConfig(ctx, opts.Application.Config().ConnConfig.Copy())
	if err != nil {
		return fmt.Errorf("migrate: connecting: %w", err)
	}
	defer func() {
		if err := conn.Close(ctx); err != nil {
			opts.Logger.WarnContext(ctx, "migrate: closing the migration connection", slog.Any("error", err))
		}
	}()

	tx, err := conn.Begin(ctx)
	if err != nil {
		return fmt.Errorf("migrate: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, bootUpMigrationLock); err != nil {
		return fmt.Errorf("migrate: acquiring boot migration lock: %w", err)
	}

	applied, err := appliedNames(ctx, tx)
	if err != nil {
		return err
	}
	state := BootDirection(applied, bundled)
	switch state.Direction {
	case DirectionAhead:
		logUnknownApplied(ctx, opts.Logger, "application", imageVersion, state.UnknownApplied)
		return nil
	case DirectionCurrent:
		opts.Logger.InfoContext(ctx, "No application migrations pending: Applied by previous instance. Skipping migration process.")
		return nil
	case DirectionInvalid:
		return invalidHistoryError("application", imageVersion, state)
	case DirectionBehind:
	}
	if len(applied) > 0 {
		return fmt.Errorf("application database has %d pending migrations: %w", len(state.Pending), ErrIncrementalMigration)
	}

	// An instance that stopped after creating the empty bookkeeping tables leaves them behind; the baseline recreates them.
	for _, table := range []string{migrationTable, lockTable, startupLockTable} {
		if _, err := tx.Exec(ctx, `DROP TABLE IF EXISTS public.`+table); err != nil {
			return fmt.Errorf("migrate: dropping empty %s: %w", table, err)
		}
	}
	for _, script := range []string{opts.Baseline, opts.KnexMigrations} {
		if _, err := tx.Conn().PgConn().Exec(ctx, script).ReadAll(); err != nil {
			return fmt.Errorf("migrate: applying bundled schema: %w", err)
		}
	}
	if opts.Production {
		if _, err := tx.Exec(ctx, `UPDATE public.infisical_migrations SET name = REPLACE(name, '.ts', '.mjs')`); err != nil {
			return fmt.Errorf("migrate: recording migration names: %w", err)
		}
	}
	if err := createStartupLockTable(ctx, tx); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("migrate: commit: %w", err)
	}
	opts.Logger.InfoContext(ctx, "Migrations completed successfully", slog.Int("count", len(bundled)))
	return nil
}

// createStartupLockTable creates the table the TypeScript backend serializes its
// startup migrations with, so a TypeScript instance started later finds it.
func createStartupLockTable(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS public.infisical_migrations_startup_lock (
			index serial PRIMARY KEY,
			is_locked integer,
			session_id varchar(255),
			node varchar(255),
			heartbeat_updated_at timestamptz
		)`)
	if err != nil {
		return fmt.Errorf("migrate: creating startup lock table: %w", err)
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO public.infisical_migrations_startup_lock (is_locked)
		SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM public.infisical_migrations_startup_lock)`)
	if err != nil {
		return fmt.Errorf("migrate: initializing startup lock table: %w", err)
	}
	return nil
}

// sanitizedSchema reports the unported GENERATE_SANITIZED_SCHEMA step the way the
// TypeScript backend reports a failure of it: fatal only with FAIL_ON_SANITIZED_SCHEMA_ERROR.
func sanitizedSchema(ctx context.Context, opts *Options) error {
	if !opts.GenerateSanitizedSchema {
		return nil
	}
	opts.Logger.ErrorContext(ctx, "SANITIZED_SCHEMA_ERROR: Failed to create sanitized schema",
		slog.String("errorId", "SANITIZED_SCHEMA_ERROR"), slog.Any("error", ErrSanitizedSchema))
	if opts.FailOnSanitizedSchemaError {
		return ErrSanitizedSchema
	}
	return nil
}

type querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

func hasMigrationTable(ctx context.Context, db querier) (bool, error) {
	var exists bool
	if err := db.QueryRow(ctx, `SELECT to_regclass('public.infisical_migrations') IS NOT NULL`).Scan(&exists); err != nil {
		return false, fmt.Errorf("migrate: checking migration table: %w", err)
	}
	return exists, nil
}

func appliedNames(ctx context.Context, db querier) ([]string, error) {
	exists, err := hasMigrationTable(ctx, db)
	if err != nil || !exists {
		return nil, err
	}
	rows, err := db.Query(ctx, `SELECT name FROM public.infisical_migrations ORDER BY id`)
	if err != nil {
		return nil, fmt.Errorf("migrate: reading applied migrations: %w", err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("migrate: reading applied migrations: %w", err)
	}
	return names, nil
}

func bootState(ctx context.Context, db querier, bundled []string) (BootState, error) {
	applied, err := appliedNames(ctx, db)
	if err != nil {
		return BootState{}, err
	}
	return BootDirection(applied, bundled), nil
}

// renameDevMigrationNames fixes a production database whose migrations were recorded by a development build.
func renameDevMigrationNames(ctx context.Context, db querier) error {
	exists, err := hasMigrationTable(ctx, db)
	if err != nil || !exists {
		return err
	}
	var first string
	err = db.QueryRow(ctx, `SELECT name FROM public.infisical_migrations LIMIT 1`).Scan(&first)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("migrate: reading first migration name: %w", err)
	}
	if !strings.Contains(first, ".ts") {
		return nil
	}
	if _, err := db.Exec(ctx, `UPDATE public.infisical_migrations SET name = REPLACE(name, '.ts', '.mjs')`); err != nil {
		return fmt.Errorf("migrate: renaming migration names: %w", err)
	}
	return nil
}

func logUnknownApplied(ctx context.Context, logger *slog.Logger, databaseName, imageVersion string, unknownApplied []string) {
	logger.WarnContext(ctx, unknownAppliedMessage(databaseName, imageVersion, unknownApplied),
		slog.String("databaseName", databaseName),
		slog.String("imageVersion", imageVersion),
		slog.Int("unknownAppliedMigrationCount", len(unknownApplied)),
		slog.Any("unknownAppliedMigrationNames", unknownApplied[max(0, len(unknownApplied)-5):]),
	)
}
