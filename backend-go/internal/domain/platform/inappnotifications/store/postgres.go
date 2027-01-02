package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

const (
	listTimeout           = 2 * time.Minute
	pruneStatementTimeout = 10 * time.Minute
)

// querier is the part of a pool and of a transaction the store uses.
type querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

type postgres struct {
	db pg.DB
	// tx is set on the Store handed to InTx's work; reads and writes then share it.
	tx pgx.Tx
}

// NewPostgres returns the Store backed by the user_notifications table.
func NewPostgres(db pg.DB) Store { return &postgres{db: db} }

func (s *postgres) writer() querier {
	if s.tx != nil {
		return s.tx
	}
	return s.db.Primary()
}

func (s *postgres) reader() querier {
	if s.tx != nil {
		return s.tx
	}
	return s.db.Replica()
}

const columns = `id, "userId"::text, "orgId"::text, type, title, body, link, "isRead", "createdAt", "updatedAt"`

// visible must stay the same rule as models.Notification.IsVisibleIn.
const visible = `"userId" = @userId AND ("orgId" = @orgId OR "orgId" IS NULL)`

type row struct {
	ID        uuid.UUID `db:"id"`
	UserID    string    `db:"userId"`
	OrgID     *string   `db:"orgId"`
	Type      string    `db:"type"`
	Title     string    `db:"title"`
	Body      *string   `db:"body"`
	Link      *string   `db:"link"`
	IsRead    bool      `db:"isRead"`
	CreatedAt time.Time `db:"createdAt"`
	UpdatedAt time.Time `db:"updatedAt"`
}

func (r *row) model() *models.Notification {
	return &models.Notification{
		ID: r.ID, UserID: r.UserID, OrgID: r.OrgID, Type: models.Type(r.Type), Title: r.Title, Body: r.Body,
		Link: r.Link, IsRead: r.IsRead, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("UserNotification: %s", op).WithErrf("inappnotifications.%s: %w", op, err)
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Notification, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return r.model(), nil
}

func (s *postgres) Insert(ctx context.Context, notifications []*models.Notification) error {
	if len(notifications) == 0 {
		return nil
	}
	batch := &pgx.Batch{}
	for _, n := range notifications {
		batch.Queue(`
			INSERT INTO user_notifications (id, "userId", "orgId", type, title, body, link, "isRead", "createdAt", "updatedAt")
			VALUES (@id, @userId, @orgId, @type, @title, @body, @link, @isRead, @createdAt, @updatedAt)`,
			pgx.NamedArgs{
				"id": n.ID, "userId": n.UserID, "orgId": n.OrgID, "type": string(n.Type), "title": n.Title, "body": n.Body,
				"link": n.Link, "isRead": n.IsRead, "createdAt": n.CreatedAt, "updatedAt": n.UpdatedAt,
			})
	}
	insert := func(tx pgx.Tx) error { return tx.SendBatch(ctx, batch).Close() }
	var err error
	if s.tx != nil {
		err = insert(s.tx)
	} else {
		// One transaction, so a batch is stored whole or not at all.
		err = pgx.BeginFunc(ctx, s.db.Primary(), insert)
	}
	if err != nil {
		return dbErr("insert", err)
	}
	return nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Notification, error) {
	rows, err := s.reader().Query(ctx, `SELECT `+columns+` FROM user_notifications WHERE id = @id LIMIT 1`, pgx.NamedArgs{"id": id})
	return one(rows, err, "findById")
}

func (s *postgres) ListVisible(ctx context.Context, query ListQuery) ([]*models.Notification, error) {
	ctx, cancel := context.WithTimeout(ctx, listTimeout)
	defer cancel()
	rows, err := s.reader().Query(ctx, `
		SELECT `+columns+` FROM user_notifications
		WHERE `+visible+` AND "createdAt" >= @createdFrom AND "createdAt" < @createdBefore
		ORDER BY "createdAt" DESC
		LIMIT @limit`,
		pgx.NamedArgs{
			"userId": query.UserID, "orgId": query.OrgID, "createdFrom": query.CreatedFrom,
			"createdBefore": query.CreatedBefore, "limit": query.Limit,
		})
	if err != nil {
		return nil, dbErr("listVisible", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr("listVisible", err)
	}
	notifications := make([]*models.Notification, len(found))
	for i := range found {
		notifications[i] = found[i].model()
	}
	return notifications, nil
}

func (s *postgres) Save(ctx context.Context, notification *models.Notification) (*models.Notification, error) {
	rows, err := s.writer().Query(ctx,
		`UPDATE user_notifications SET "isRead" = @isRead WHERE id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": notification.ID, "isRead": notification.IsRead})
	return one(rows, err, "save")
}

func (s *postgres) Delete(ctx context.Context, notification *models.Notification) error {
	if _, err := s.writer().Exec(ctx, `DELETE FROM user_notifications WHERE id = @id`, pgx.NamedArgs{"id": notification.ID}); err != nil {
		return dbErr("delete", err)
	}
	return nil
}

func (s *postgres) MarkAllVisibleAsRead(ctx context.Context, scope InboxScope) error {
	if _, err := s.writer().Exec(ctx, `UPDATE user_notifications SET "isRead" = true WHERE `+visible,
		pgx.NamedArgs{"userId": scope.UserID, "orgId": scope.OrgID}); err != nil {
		return dbErr("markAllVisibleAsRead", err)
	}
	return nil
}

func (s *postgres) DeleteVisibleRead(ctx context.Context, scope InboxScope) error {
	if _, err := s.writer().Exec(ctx, `DELETE FROM user_notifications WHERE `+visible+` AND "isRead" = true`,
		pgx.NamedArgs{"userId": scope.UserID, "orgId": scope.OrgID}); err != nil {
		return dbErr("deleteVisibleRead", err)
	}
	return nil
}

func (s *postgres) DeleteCreatedBefore(ctx context.Context, cutoff time.Time, limit int) (int, error) {
	if s.tx == nil {
		return 0, dbErr("deleteCreatedBefore", errors.New("must run inside InTx"))
	}
	if _, err := s.tx.Exec(ctx, `SET LOCAL statement_timeout = 600000`); err != nil {
		return 0, dbErr("deleteCreatedBefore", err)
	}
	ctx, cancel := context.WithTimeout(ctx, pruneStatementTimeout)
	defer cancel()
	tag, err := s.tx.Exec(ctx, `
		DELETE FROM user_notifications WHERE id IN (
			SELECT id FROM user_notifications WHERE "createdAt" < @cutoff ORDER BY "createdAt" DESC LIMIT @limit
		)`, pgx.NamedArgs{"cutoff": cutoff, "limit": limit})
	if err != nil {
		return 0, dbErr("deleteCreatedBefore", err)
	}
	return int(tag.RowsAffected()), nil
}

func (s *postgres) InTx(ctx context.Context, work func(tx Store) error) error {
	if s.tx != nil {
		return work(s)
	}
	tx, err := s.db.Primary().Begin(ctx)
	if err != nil {
		return dbErr("begin", err)
	}
	if err := work(&postgres{db: s.db, tx: tx}); err != nil {
		if rollbackErr := tx.Rollback(ctx); rollbackErr != nil && !errors.Is(rollbackErr, pgx.ErrTxClosed) {
			return errors.Join(err, dbErr("rollback", rollbackErr))
		}
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return dbErr("commit", err)
	}
	return nil
}
