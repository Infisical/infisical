package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/usersession/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// A refresh that cannot get the session row within this long is refused rather than left holding a
// connection; the pending grace entry outlives it.
const refreshRotationTimeout = 5 * time.Second

const sessionColumns = `id::text, ip, "userAgent", "refreshVersion", "accessVersion", "lastUsed", "createdAt", "updatedAt", "userId"::text`

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func (s *postgres) FindByID(ctx context.Context, key models.Key, from pgtx.ReadFrom) (*models.Session, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+sessionColumns+` FROM auth_token_sessions WHERE id = @id AND "userId" = @userId LIMIT 1`,
		pgx.NamedArgs{"id": key.ID, "userId": key.UserID})
	return one(rows, err, "FindOneTokenSession")
}

func (s *postgres) FindByIDForAnyUser(ctx context.Context, id string, from pgtx.ReadFrom) (*models.Session, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+sessionColumns+` FROM auth_token_sessions WHERE id = @id LIMIT 1`, pgx.NamedArgs{"id": id})
	return one(rows, err, "FindTokenSessionById")
}

func (s *postgres) FindByDevice(ctx context.Context, d models.Device) (*models.Session, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+sessionColumns+` FROM auth_token_sessions
		 WHERE "userId" = @userId AND ip = @ip AND "userAgent" = @userAgent LIMIT 1`,
		pgx.NamedArgs{"userId": d.UserID, "ip": d.IP, "userAgent": d.UserAgent})
	return one(rows, err, "FindOneTokenSession")
}

func (s *postgres) PageByDevice(ctx context.Context, d models.Device, afterID string, limit int) ([]*models.Session, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+sessionColumns+` FROM auth_token_sessions
		 WHERE "userId" = @userId AND ip = @ip AND "userAgent" = @userAgent
		   AND (@afterId = '' OR id > NULLIF(@afterId, '')::uuid)
		 ORDER BY id ASC LIMIT @limit`,
		pgx.NamedArgs{"userId": d.UserID, "ip": d.IP, "userAgent": d.UserAgent, "afterId": afterID, "limit": limit})
	return many(rows, err, "PageTokenSessionsByDevice")
}

func (s *postgres) PageByUser(ctx context.Context, userID string, page Page) ([]*models.Session, int, error) {
	reader := s.conn.Reader(pgtx.Replica)
	rows, err := reader.Query(ctx,
		`SELECT `+sessionColumns+` FROM auth_token_sessions WHERE "userId" = @userId
		 ORDER BY "lastUsed" DESC, id ASC OFFSET @offset LIMIT @limit`,
		pgx.NamedArgs{"userId": userID, "offset": page.Offset, "limit": page.Limit})
	sessions, err := many(rows, err, "PageTokenSessionsByUser")
	if err != nil {
		return nil, 0, err
	}
	var total int
	err = reader.QueryRow(ctx, `SELECT count(id) FROM auth_token_sessions WHERE "userId" = @userId`,
		pgx.NamedArgs{"userId": userID}).Scan(&total)
	if err != nil {
		return nil, 0, dbErr("PageTokenSessionsByUser", err)
	}
	return sessions, total, nil
}

func (s *postgres) Insert(ctx context.Context, d models.Device) (*models.Session, error) {
	rows, err := s.conn.Writer().Query(ctx,
		`INSERT INTO auth_token_sessions ("userId", ip, "userAgent", "accessVersion", "refreshVersion", "lastUsed")
		 VALUES (@userId, @ip, @userAgent, 1, 1, now()) RETURNING `+sessionColumns,
		pgx.NamedArgs{"userId": d.UserID, "ip": d.IP, "userAgent": d.UserAgent})
	return one(rows, err, "InsertTokenSession")
}

func (s *postgres) BumpVersions(ctx context.Context, key models.Key) (*models.Session, error) {
	rows, err := s.conn.Writer().Query(ctx,
		`UPDATE auth_token_sessions SET "accessVersion" = "accessVersion" + 1, "refreshVersion" = "refreshVersion" + 1
		 WHERE id = @id AND "userId" = @userId RETURNING `+sessionColumns,
		pgx.NamedArgs{"id": key.ID, "userId": key.UserID})
	return one(rows, err, "IncrementTokenSessionVersion")
}

func (s *postgres) AdvanceRefreshVersion(ctx context.Context, key models.Key, expected int) (*models.Session, error) {
	ctx, cancel := context.WithTimeout(ctx, refreshRotationTimeout)
	defer cancel()
	rows, err := s.conn.Writer().Query(ctx,
		`UPDATE auth_token_sessions SET "refreshVersion" = "refreshVersion" + 1, "lastUsed" = now()
		 WHERE id = @id AND "userId" = @userId AND "refreshVersion" = @expected RETURNING `+sessionColumns,
		pgx.NamedArgs{"id": key.ID, "userId": key.UserID, "expected": expected})
	session, err := one(rows, err, "IncrementRefreshVersion")
	if err != nil && isTimeout(err) {
		return nil, errutil.GatewayTimeout("Refreshing your session took too long. Try again.").WithErr(err)
	}
	return session, err
}

func (s *postgres) Delete(ctx context.Context, key models.Key) (int, error) {
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM auth_token_sessions WHERE "userId" = @userId AND id = @id`,
		pgx.NamedArgs{"id": key.ID, "userId": key.UserID})
	if err != nil {
		return 0, dbErr("Delete token session", err)
	}
	return int(tag.RowsAffected()), nil
}

func (s *postgres) DeleteByUser(ctx context.Context, userID string) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM auth_token_sessions WHERE "userId" = @userId`,
		pgx.NamedArgs{"userId": userID})
	if err != nil {
		return dbErr("Delete token session", err)
	}
	return nil
}

func (s *postgres) DeleteByUserAgent(ctx context.Context, userAgent string) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM auth_token_sessions WHERE "userAgent" = @userAgent`,
		pgx.NamedArgs{"userAgent": userAgent})
	if err != nil {
		return dbErr("Delete token session by user agent", err)
	}
	return nil
}

func (s *postgres) MarkUsed(ctx context.Context, id string, staleBefore time.Time) error {
	_, err := s.conn.Writer().Exec(ctx,
		`UPDATE auth_token_sessions SET "lastUsed" = now() WHERE id = @id AND "lastUsed" < @staleBefore`,
		pgx.NamedArgs{"id": id, "staleBefore": staleBefore})
	if err != nil {
		return dbErr("UpdateTokenSessionLastUsed", err)
	}
	return nil
}

func isTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && (pgErr.Code == "55P03" || pgErr.Code == "57014")
}

func dbErr(operation string, err error) error {
	return errutil.DatabaseErr("%s", operation).WithErrf("usersession store %s: %w", operation, err)
}

func one(rows pgx.Rows, err error, operation string) (*models.Session, error) {
	sessions, err := many(rows, err, operation)
	if err != nil || len(sessions) == 0 {
		return nil, err
	}
	return sessions[0], nil
}

func many(rows pgx.Rows, err error, operation string) ([]*models.Session, error) {
	if err != nil {
		return nil, dbErr(operation, err)
	}
	defer rows.Close()
	sessions := []*models.Session{}
	for rows.Next() {
		var rec models.Record
		if err := rows.Scan(&rec.ID, &rec.IP, &rec.UserAgent, &rec.RefreshVersion, &rec.AccessVersion,
			&rec.LastUsed, &rec.CreatedAt, &rec.UpdatedAt, &rec.UserID); err != nil {
			return nil, dbErr(operation, err)
		}
		sessions = append(sessions, models.Restore(rec))
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(operation, err)
	}
	return sessions, nil
}
