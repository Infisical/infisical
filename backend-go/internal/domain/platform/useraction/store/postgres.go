package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/useraction/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const columns = `id::text, "userId"::text, action, "createdAt", "updatedAt"`

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func scan(row pgx.Row, operation string) (*models.UserAction, error) {
	var a models.UserAction
	err := row.Scan(&a.ID, &a.UserID, &a.Action, &a.CreatedAt, &a.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("%s", operation).WithErrf("useraction store %s: %w", operation, err)
	}
	return &a, nil
}

func (s *postgres) Find(ctx context.Context, userID, action string) (*models.UserAction, error) {
	row := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+columns+` FROM user_actions WHERE "userId" = $1 AND action = $2 LIMIT 1`, userID, action)
	return scan(row, "Find one user action")
}

func (s *postgres) Insert(ctx context.Context, userID, action string) (*models.UserAction, error) {
	row := s.conn.Writer().QueryRow(ctx,
		`INSERT INTO user_actions ("userId", action) VALUES ($1, $2) RETURNING `+columns, userID, action)
	return scan(row, "Create user action")
}
