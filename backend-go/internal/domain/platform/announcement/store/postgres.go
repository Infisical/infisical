package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/announcement/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func (s *postgres) FindUserState(ctx context.Context, id uuid.UUID) (*models.UserState, error) {
	row := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "createdAt","lastSeenAnnouncementId" FROM users WHERE id=@id`, pgx.NamedArgs{"id": id})
	return scan(row, "Find by id")
}

func (s *postgres) MarkSeen(ctx context.Context, id uuid.UUID, announcement string) (*models.UserState, error) {
	row := s.conn.Writer().QueryRow(ctx, `UPDATE users SET "lastSeenAnnouncementId"=@announcement WHERE id=@id RETURNING "createdAt","lastSeenAnnouncementId"`, pgx.NamedArgs{"id": id, "announcement": announcement})
	return scan(row, "Update by id")
}

func scan(row pgx.Row, op string) (*models.UserState, error) {
	var state models.UserState
	if err := row.Scan(&state.CreatedAt, &state.LastSeen); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, errutil.DatabaseErr("Failed to execute db ops").WithName(op).WithErr(err)
	}
	return &state, nil
}
