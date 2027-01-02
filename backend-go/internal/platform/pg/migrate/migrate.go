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
	migrationTable = "infisical_migrations"
	lockTable      = migrationTable + "_lock"

	// bootUpMigrationLock is PgSqlLock.BootUpMigration, which the TypeScript backend
	// also takes before it initializes the migration tables.
	bootUpMigrationLock int64 = 2023
)

// ErrIncrementalMigration means the database is migrated up to an older release.
// Knex migrations are TypeScript and cannot be run by this binary.
var ErrIncrementalMigration = errors.New("migrate: this image cannot apply individual migrations to a partly migrated database; start the TypeScript Infisical image of this release once so it applies them, then start this image again")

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
	// WorkerOnly is an instance whose INFISICAL_RUN_MODES lacks "api": it checks the schema and leaves migrating to an API instance.
	WorkerOnly bool
	// GenerateSanitizedSchema, SanitizedSchemaRole and FailOnSanitizedSchemaError are the env vars of the same name.
	GenerateSanitizedSchema    bool
	SanitizedSchemaRole        string
	FailOnSanitizedSchemaError bool
	// StartupLock overrides the startup lock timings; leave zero outside tests.
	StartupLock LockTiming
}

// Run brings the databases to the bundled schema before the server starts,
// following runMigrations in the TypeScript backend:
//   - ahead (a newer image migrated it): warn and boot;
//   - current: boot;
//   - invalid (forked history): fail;
//   - behind: create the whole schema when nothing was ever applied, otherwise
//     fail with ErrIncrementalMigration.
//
// The audit log database, when there is one, is migrated before the application database.
func Run(ctx context.Context, opts *Options) error {
	bundled := BundledNames(opts.KnexMigrations, opts.Production)
	imageVersion := imageVersionTag(opts.PlatformVersion)

	if opts.WorkerOnly {
		return checkWithoutMigrating(ctx, opts, bundled, imageVersion)
	}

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

	application, err := bootState(ctx, opts.Application, bundled)
	if err != nil {
		return err
	}
	switch application.Direction {
	case DirectionAhead:
		logUnknownApplied(ctx, opts.Logger, "application", imageVersion, application.UnknownApplied)
		return nil
	case DirectionCurrent:
		opts.Logger.InfoContext(ctx, "No migrations pending: Skipping migration process.")
		return recreateSanitizedSchema(ctx, opts)
	case DirectionInvalid:
		return invalidHistoryError("application", imageVersion, application)
	case DirectionBehind:
	}
	// Refused before the audit log database is touched, so a boot that cannot finish changes nothing.
	if application.partlyMigrated(bundled) {
		return fmt.Errorf("application database has %d pending migrations: %w", len(application.Pending), ErrIncrementalMigration)
	}

	if opts.AuditLog != nil {
		if err := migrateAuditLogDB(ctx, opts, bundled, imageVersion); err != nil {
			return err
		}
	}

	if err := ensureStartupLockTable(ctx, opts.Application); err != nil {
		return err
	}
	opts.Logger.InfoContext(ctx, "Running application migrations.")
	err = withStartupLock(ctx, opts.Logger, opts.Application, opts.StartupLock, func(ctx context.Context) error {
		if opts.GenerateSanitizedSchema {
			// Views over the tables would block the migrations from altering them.
			if err := dropSanitizedSchema(ctx, opts.Logger, opts.Application); err != nil {
				return err
			}
		}
		return createSchema(ctx, opts, opts.Application, "application", bundled, imageVersion)
	})
	if err != nil {
		return err
	}
	opts.Logger.InfoContext(ctx, "Finished application migrations.")

	if opts.GenerateSanitizedSchema {
		err := createSanitizedSchema(ctx, opts.Logger, opts.Application, opts.SanitizedSchemaRole)
		return sanitizedSchemaFailure(ctx, opts, "create", "Failed to create sanitized schema after migrations", err)
	}
	return nil
}

// checkWithoutMigrating is the boot check of an instance that does not serve the
// API: only API instances migrate, so they never run behind a schema a worker applied.
func checkWithoutMigrating(ctx context.Context, opts *Options, bundled []string, imageVersion string) error {
	state, err := bootState(ctx, opts.Application, bundled)
	if err != nil {
		return err
	}
	switch state.Direction {
	case DirectionInvalid:
		return invalidHistoryError("application", imageVersion, state)
	case DirectionBehind:
		opts.Logger.WarnContext(ctx, fmt.Sprintf("Skipping migrations: not an api run mode [direction=behind] [pendingCount=%d]. Waiting on an api pod to apply them.", len(state.Pending)))
	case DirectionAhead, DirectionCurrent:
		opts.Logger.InfoContext(ctx, fmt.Sprintf("Skipping migrations: not an api run mode [direction=%s]", state.Direction))
	}
	return nil
}

// migrateAuditLogDB gives the audit log database the same schema as the
// application database, as the TypeScript backend does by running every migration on both.
func migrateAuditLogDB(ctx context.Context, opts *Options, bundled []string, imageVersion string) error {
	state, err := bootState(ctx, opts.AuditLog, bundled)
	if err != nil {
		return err
	}
	switch state.Direction {
	case DirectionAhead:
		logUnknownApplied(ctx, opts.Logger, "audit-log", imageVersion, state.UnknownApplied)
		return nil
	case DirectionCurrent:
		opts.Logger.InfoContext(ctx, "No audit log migrations pending: Skipping migration process.")
		return nil
	case DirectionInvalid:
		return invalidHistoryError("audit-log", imageVersion, state)
	case DirectionBehind:
	}
	if state.partlyMigrated(bundled) {
		return fmt.Errorf("audit log database has %d pending migrations: %w", len(state.Pending), ErrIncrementalMigration)
	}

	if err := ensureStartupLockTable(ctx, opts.AuditLog); err != nil {
		return err
	}
	opts.Logger.InfoContext(ctx, "Running audit log migrations.")
	err = withStartupLock(ctx, opts.Logger, opts.AuditLog, opts.StartupLock, func(ctx context.Context) error {
		return createSchema(ctx, opts, opts.AuditLog, "audit-log", bundled, imageVersion)
	})
	if err != nil {
		return err
	}
	opts.Logger.InfoContext(ctx, "Finished audit log migrations.")
	return nil
}

// createSchema applies the bundled schema to a database no migration ever ran
// on. The caller holds the startup lock; an instance that waited for it finds
// the schema current.
func createSchema(ctx context.Context, opts *Options, db *pgxpool.Pool, databaseName string, bundled []string, imageVersion string) error {
	// pg_dump scripts change session settings (search_path among them), so they run on a connection that is not pooled.
	conn, err := pgx.ConnectConfig(ctx, db.Config().ConnConfig.Copy())
	if err != nil {
		return fmt.Errorf("migrate: connecting: %w", err)
	}
	defer func() {
		if err := conn.Close(context.WithoutCancel(ctx)); err != nil {
			opts.Logger.WarnContext(ctx, "migrate: closing the migration connection", slog.Any("error", err))
		}
	}()

	tx, err := conn.Begin(ctx)
	if err != nil {
		return fmt.Errorf("migrate: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	applied, err := appliedNames(ctx, tx)
	if err != nil {
		return err
	}
	state := BootDirection(applied, bundled)
	switch state.Direction {
	case DirectionAhead:
		logUnknownApplied(ctx, opts.Logger, databaseName, imageVersion, state.UnknownApplied)
		return nil
	case DirectionCurrent:
		if databaseName == "audit-log" {
			opts.Logger.InfoContext(ctx, "No audit log migrations pending: Applied by previous instance. Skipping migration process.")
		} else {
			opts.Logger.InfoContext(ctx, "No application migrations pending: Applied by previous instance. Skipping migration process.")
		}
		return nil
	case DirectionInvalid:
		return invalidHistoryError(databaseName, imageVersion, state)
	case DirectionBehind:
	}
	if state.partlyMigrated(bundled) {
		return fmt.Errorf("%s database has %d pending migrations: %w", databaseName, len(state.Pending), ErrIncrementalMigration)
	}

	// An instance that stopped after creating the empty bookkeeping tables leaves them behind; the baseline recreates them.
	for _, table := range []string{migrationTable, lockTable} {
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
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("migrate: commit: %w", err)
	}
	return nil
}

// recreateSanitizedSchema rebuilds the views on a boot that had nothing to
// migrate. Instances booting together try the advisory lock; the ones that do
// not get it leave the work to the one that did.
func recreateSanitizedSchema(ctx context.Context, opts *Options) error {
	if !opts.GenerateSanitizedSchema {
		return nil
	}
	err := func() error {
		tx, err := opts.Application.Begin(ctx)
		if err != nil {
			return fmt.Errorf("begin: %w", err)
		}
		defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

		var locked bool
		if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock($1)`, sanitizedSchemaLock).Scan(&locked); err != nil {
			return fmt.Errorf("acquiring sanitized schema lock: %w", err)
		}
		if !locked {
			opts.Logger.InfoContext(ctx, "Skipping sanitized schema generation: another instance is currently generating the schema")
			return nil
		}
		opts.Logger.InfoContext(ctx, "Acquired sanitized schema generation lock")
		if err := dropSanitizedSchema(ctx, opts.Logger, tx); err != nil {
			return err
		}
		if err := createSanitizedSchema(ctx, opts.Logger, tx, opts.SanitizedSchemaRole); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}()
	return sanitizedSchemaFailure(ctx, opts, "recreate", "Failed to recreate sanitized schema", err)
}

// sanitizedSchemaFailure logs a failed generation, which stops the boot only with FAIL_ON_SANITIZED_SCHEMA_ERROR.
func sanitizedSchemaFailure(ctx context.Context, opts *Options, phase, message string, err error) error {
	if err == nil {
		opts.Logger.InfoContext(ctx, "Finished sanitized schema generation.")
		return nil
	}
	opts.Logger.ErrorContext(ctx, "SANITIZED_SCHEMA_ERROR: "+message,
		slog.String("errorId", "SANITIZED_SCHEMA_ERROR"), slog.String("phase", phase), slog.Any("error", err))
	if opts.FailOnSanitizedSchemaError {
		return fmt.Errorf("sanitized schema: %w", err)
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
