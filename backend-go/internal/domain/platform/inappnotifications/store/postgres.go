package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const listTimeout = 2 * time.Minute

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the user_notifications table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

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
	return models.Restore(models.Record{
		ID: r.ID, UserID: r.UserID, OrgID: r.OrgID, Type: models.Type(r.Type), Title: r.Title, Body: r.Body,
		Link: r.Link, IsRead: r.IsRead, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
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

// Insert is one statement, so a batch is stored whole or not at all.
func (s *postgres) Insert(ctx context.Context, notifications []*models.Notification) error {
	if len(notifications) == 0 {
		return nil
	}
	var (
		ids, userIDs          []string
		orgIDs, bodies, links []*string
		types, titles         []string
		isRead                []bool
		createdAt, updatedAt  []time.Time
	)
	for _, n := range notifications {
		rec := n.Record()
		ids, userIDs, orgIDs = append(ids, rec.ID.String()), append(userIDs, rec.UserID), append(orgIDs, rec.OrgID)
		types, titles = append(types, string(rec.Type)), append(titles, rec.Title)
		bodies, links, isRead = append(bodies, rec.Body), append(links, rec.Link), append(isRead, rec.IsRead)
		createdAt, updatedAt = append(createdAt, rec.CreatedAt), append(updatedAt, rec.UpdatedAt)
	}
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO user_notifications (id, "userId", "orgId", type, title, body, link, "isRead", "createdAt", "updatedAt")
		SELECT * FROM unnest(@ids::uuid[], @userIds::uuid[], @orgIds::uuid[], @types::text[], @titles::text[],
			@bodies::text[], @links::text[], @isRead::boolean[], @createdAt::timestamptz[], @updatedAt::timestamptz[])`,
		pgx.NamedArgs{
			"ids": ids, "userIds": userIDs, "orgIds": orgIDs, "types": types, "titles": titles, "bodies": bodies,
			"links": links, "isRead": isRead, "createdAt": createdAt, "updatedAt": updatedAt,
		})
	if err != nil {
		return dbErr("insert", err)
	}
	return nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Notification, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM user_notifications WHERE id = @id LIMIT 1`, pgx.NamedArgs{"id": id})
	return one(rows, err, "findById")
}

func (s *postgres) ListVisible(ctx context.Context, query *ListQuery) ([]*models.Notification, error) {
	ctx, cancel := context.WithTimeout(ctx, listTimeout)
	defer cancel()
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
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
	rows, err := s.conn.Writer().Query(ctx,
		`UPDATE user_notifications SET "isRead" = @isRead WHERE id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": notification.ID(), "isRead": notification.IsRead()})
	return one(rows, err, "save")
}

func (s *postgres) Delete(ctx context.Context, notification *models.Notification) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM user_notifications WHERE id = @id`, pgx.NamedArgs{"id": notification.ID()}); err != nil {
		return dbErr("delete", err)
	}
	return nil
}

func (s *postgres) MarkAllVisibleAsRead(ctx context.Context, scope InboxScope) error {
	if _, err := s.conn.Writer().Exec(ctx, `UPDATE user_notifications SET "isRead" = true WHERE `+visible,
		pgx.NamedArgs{"userId": scope.UserID, "orgId": scope.OrgID}); err != nil {
		return dbErr("markAllVisibleAsRead", err)
	}
	return nil
}

func (s *postgres) DeleteVisibleRead(ctx context.Context, scope InboxScope) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM user_notifications WHERE `+visible+` AND "isRead" = true`,
		pgx.NamedArgs{"userId": scope.UserID, "orgId": scope.OrgID}); err != nil {
		return dbErr("deleteVisibleRead", err)
	}
	return nil
}

func (s *postgres) DeleteCreatedBefore(ctx context.Context, cutoff time.Time, limit int) (int, error) {
	// SET LOCAL lasts until the caller's transaction ends; outside one it has no effect.
	if _, err := s.conn.Writer().Exec(ctx, `SET LOCAL statement_timeout = 600000`); err != nil {
		return 0, dbErr("deleteCreatedBefore", err)
	}
	tag, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM user_notifications WHERE id IN (
			SELECT id FROM user_notifications WHERE "createdAt" < @cutoff ORDER BY "createdAt" DESC LIMIT @limit
		)`, pgx.NamedArgs{"cutoff": cutoff, "limit": limit})
	if err != nil {
		return 0, dbErr("deleteCreatedBefore", err)
	}
	return int(tag.RowsAffected()), nil
}
