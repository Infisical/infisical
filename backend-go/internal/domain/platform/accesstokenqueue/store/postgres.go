package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func (s *postgres) MarkServiceTokenUsed(ctx context.Context, serviceTokenID string, lastUsed time.Time) error {
	_, err := s.conn.Writer().Exec(ctx,
		`UPDATE service_tokens SET "lastUsed" = @lastUsed, "updatedAt" = NOW() WHERE id = @id`,
		pgx.NamedArgs{"id": serviceTokenID, "lastUsed": lastUsed})
	if err != nil {
		return errutil.DatabaseErr("Failed to update service token").WithErrf("MarkServiceTokenUsed(id=%s): %w", serviceTokenID, err)
	}
	return nil
}

func (s *postgres) FindServiceTokenLastUsed(ctx context.Context, serviceTokenID string) (*time.Time, error) {
	var lastUsed *time.Time
	// Primary: callers read back the stamp they just wrote.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT "lastUsed" FROM service_tokens WHERE id = @id`, pgx.NamedArgs{"id": serviceTokenID}).Scan(&lastUsed)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find service token").WithErrf("FindServiceTokenLastUsed(id=%s): %w", serviceTokenID, err)
	}
	return lastUsed, nil
}
