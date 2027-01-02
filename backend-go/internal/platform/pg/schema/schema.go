// Package schema embeds the Postgres schema the Go backend runs against.
//
// baseline.sql is a pg_dump of a database migrated by the TypeScript backend's
// Knex migrations (backend/src/db/migrations), and knex_migrations.sql is the
// matching infisical_migrations bookkeeping, so a database created here looks
// to Knex exactly like one it migrated itself. Regenerate both with
// `make schema-dump` after the TypeScript migrations change.
package schema

import (
	"context"
	_ "embed"
	"fmt"

	"github.com/jackc/pgx/v5"
)

//go:embed baseline.sql
var baseline string

//go:embed knex_migrations.sql
var knexMigrations string

// Apply creates the schema in an empty database. It is a no-op when the
// Knex bookkeeping table already exists.
func Apply(ctx context.Context, conn *pgx.Conn) error {
	var exists bool
	if err := conn.QueryRow(ctx, `SELECT to_regclass('public.infisical_migrations') IS NOT NULL`).Scan(&exists); err != nil {
		return fmt.Errorf("schema.Apply: checking existing schema: %w", err)
	}
	if exists {
		return nil
	}
	for _, script := range []string{baseline, knexMigrations} {
		if _, err := conn.PgConn().Exec(ctx, script).ReadAll(); err != nil {
			return fmt.Errorf("schema.Apply: %w", err)
		}
	}
	// pg_dump clears search_path for the session; restore it for later statements on this connection.
	if _, err := conn.Exec(ctx, `SELECT pg_catalog.set_config('search_path', 'public', false)`); err != nil {
		return fmt.Errorf("schema.Apply: restoring search_path: %w", err)
	}
	return nil
}

// Baseline is the schema-only dump of a fully migrated database.
func Baseline() string { return baseline }

// KnexMigrations is the infisical_migrations bookkeeping matching Baseline.
func KnexMigrations() string { return knexMigrations }
