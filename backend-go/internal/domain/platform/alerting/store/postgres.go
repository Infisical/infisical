package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }
type alertPostgres struct{ postgres }
type channelPostgres struct{ postgres }
type historyPostgres struct{ postgres }
type slackPostgres struct{ postgres }

func NewPostgres(conn pgtx.Conn) Store          { return postgres{conn} }
func (p postgres) Alerts() Alerts               { return &alertPostgres{p} }
func (p postgres) Channels() Channels           { return &channelPostgres{p} }
func (p postgres) History() History             { return &historyPostgres{p} }
func (p postgres) SlackMessages() SlackMessages { return &slackPostgres{p} }

func dbError(err error) error {
	return errutil.DatabaseErr("Failed to query alerting data").WithErr(err)
}
func duplicateOrDB(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "alert_unique_single_per_event" {
		return errutil.Conflict("An alert for this resource and event already exists").WithErr(err)
	}
	return dbError(err)
}

func collect[T any](ctx context.Context, q pg.Querier, sql string, args pgx.NamedArgs, scan pgx.RowToFunc[T]) ([]T, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, dbError(err)
	}
	result, err := pgx.CollectRows(rows, scan)
	if err != nil {
		return nil, dbError(err)
	}
	return result, nil
}
func scanOne[T any](row pgx.Row, scan func(pgx.Row) (T, error)) (T, error) {
	result, err := scan(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return result, dbError(err)
	}
	return result, nil
}
func exec(ctx context.Context, q pg.Querier, sql string, args pgx.NamedArgs) (int, error) {
	tag, err := q.Exec(ctx, sql, args)
	if err != nil {
		return 0, dbError(err)
	}
	return int(tag.RowsAffected()), nil
}
func lockRows(ctx context.Context, q pg.Querier, table string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := exec(ctx, q, `SELECT id FROM `+table+` WHERE id=ANY(@ids::uuid[]) ORDER BY id FOR UPDATE`, pgx.NamedArgs{"ids": ids})
	return err
}

// The lock key must match pgAdvisoryLockHashText so old and new pods enforce the same resource limit.
func LockAlertsPerResource(ctx context.Context, conn pgtx.Conn, resourceType, id string) error {
	var hash int32
	for _, b := range []byte("alerts-per-resource:" + resourceType + ":" + id) {
		hash = hash*33 ^ int32(b)
	}
	key := int64(hash)
	if key < 0 {
		key = -key
	}
	return conn.LockID(ctx, key%(1<<31))
}

func (p postgres) LockAlertsPerResource(ctx context.Context, resourceType, id string) error {
	return LockAlertsPerResource(ctx, p.conn, resourceType, id)
}
