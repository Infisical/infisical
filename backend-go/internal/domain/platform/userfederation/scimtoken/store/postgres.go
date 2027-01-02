package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type tokens struct{ conn pgtx.Conn }

func NewTokenStore(conn pgtx.Conn) TokenStore { return &tokens{conn: conn} }

const tokenColumns = `id, "orgId", description, "ttlDays", "expiryNotificationSent", "createdAt", "updatedAt"`

type tokenRow struct {
	ID                     string    `db:"id"`
	OrgID                  uuid.UUID `db:"orgId"`
	Description            string    `db:"description"`
	TTLDays                int64     `db:"ttlDays"`
	ExpiryNotificationSent *bool     `db:"expiryNotificationSent"`
	CreatedAt              time.Time `db:"createdAt"`
	UpdatedAt              time.Time `db:"updatedAt"`
}

func tokenErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query SCIM tokens").WithErrf("scimtoken.%s: %w", op, err)
}

func collectTokens(rows pgx.Rows, queryErr error, op string) ([]*models.Token, error) {
	if queryErr != nil {
		return nil, tokenErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[tokenRow])
	if err != nil {
		return nil, tokenErr(op, err)
	}
	out := make([]*models.Token, len(found))
	for i, r := range found {
		out[i] = models.RestoreToken(models.TokenRecord(r))
	}
	return out, nil
}

func first(found []*models.Token, err error) (*models.Token, error) {
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (s *tokens) FindByID(ctx context.Context, id string, from pgtx.ReadFrom) (*models.Token, error) {
	if _, err := uuid.Parse(id); err != nil {
		return nil, nil
	}
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+tokenColumns+` FROM scim_tokens WHERE id = @id`, pgx.NamedArgs{"id": id})
	return first(collectTokens(rows, err, "FindByID"))
}

func (s *tokens) ListByOrgID(ctx context.Context, orgID uuid.UUID) ([]*models.Token, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+tokenColumns+` FROM scim_tokens WHERE "orgId" = @orgId`, pgx.NamedArgs{"orgId": orgID})
	return collectTokens(rows, err, "ListByOrgID")
}

func (s *tokens) CountInOrgTree(ctx context.Context, rootOrgID uuid.UUID, from pgtx.ReadFrom) (int, error) {
	var count int
	err := s.conn.Reader(from).QueryRow(ctx,
		`SELECT count(id) FROM scim_tokens WHERE "orgId" IN `+sqlfilter.OrgTreeIDs("@orgId"),
		pgx.NamedArgs{"orgId": rootOrgID}).Scan(&count)
	if err != nil {
		return 0, tokenErr("CountInOrgTree", err)
	}
	return count, nil
}

func (s *tokens) ListExpiring(ctx context.Context, limit, offset int, from pgtx.ReadFrom) ([]*models.Token, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `
		SELECT `+tokenColumns+` FROM scim_tokens
		WHERE "ttlDays" > 0
		  AND ("createdAt" + INTERVAL '1 day' * "ttlDays") < NOW() + INTERVAL '7 days'
		  AND ("createdAt" + INTERVAL '1 day' * "ttlDays") > NOW()
		  AND "expiryNotificationSent" = false
		ORDER BY id ASC LIMIT @limit OFFSET @offset`, pgx.NamedArgs{"limit": limit, "offset": offset})
	return collectTokens(rows, err, "ListExpiring")
}

func (s *tokens) Insert(ctx context.Context, token *models.Token) (*models.Token, error) {
	rec := token.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO scim_tokens (id, "orgId", description, "ttlDays", "expiryNotificationSent", "createdAt", "updatedAt")
		VALUES (@id, @orgId, @description, @ttlDays, @notified, @createdAt, @updatedAt) RETURNING `+tokenColumns,
		pgx.NamedArgs{
			"id": rec.ID, "orgId": rec.OrgID, "description": rec.Description, "ttlDays": rec.TTLDays,
			"notified": rec.ExpiryNotificationSent, "createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt,
		})
	return first(collectTokens(rows, err, "Insert"))
}

func (s *tokens) MarkExpiryNotified(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx,
		`UPDATE scim_tokens SET "expiryNotificationSent" = true WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return tokenErr("MarkExpiryNotified", err)
	}
	return nil
}

func (s *tokens) Delete(ctx context.Context, id string) (*models.Token, error) {
	if _, err := uuid.Parse(id); err != nil {
		return nil, nil
	}
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM scim_tokens WHERE id = @id RETURNING `+tokenColumns, pgx.NamedArgs{"id": id})
	return first(collectTokens(rows, err, "Delete"))
}

type events struct{ conn pgtx.Conn }

func NewEventStore(conn pgtx.Conn) EventStore { return &events{conn: conn} }

const eventColumns = `id, "orgId", "eventType", event, "createdAt", "updatedAt"`

func scanEvent(row pgx.CollectableRow) (*models.Event, error) {
	var e models.Event
	var payload []byte
	if err := row.Scan(&e.ID, &e.OrgID, &e.EventType, &payload, &e.CreatedAt, &e.UpdatedAt); err != nil {
		return nil, err
	}
	if payload != nil {
		e.Event = json.RawMessage(payload)
	}
	return &e, nil
}

func eventErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query SCIM events").WithErrf("scimtoken.%s: %w", op, err)
}

func (s *events) Insert(ctx context.Context, event *models.Event) (*models.Event, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO scim_events (id, "orgId", "eventType", event) VALUES (@id, @orgId, @eventType, @event)
		RETURNING `+eventColumns,
		pgx.NamedArgs{"id": event.ID, "orgId": event.OrgID, "eventType": event.EventType, "event": []byte(event.Event)})
	if err != nil {
		return nil, eventErr("InsertEvent", err)
	}
	saved, err := pgx.CollectExactlyOneRow(rows, scanEvent)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, eventErr("InsertEvent", err)
	}
	return saved, nil
}

func (s *events) ListSince(ctx context.Context, orgID uuid.UUID, since time.Time, limit, offset int, from pgtx.ReadFrom) ([]*models.Event, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `
		SELECT `+eventColumns+` FROM scim_events
		WHERE "orgId" = @orgId AND "createdAt" >= @since AND "createdAt" <= @until
		ORDER BY "createdAt" DESC LIMIT @limit OFFSET @offset`,
		pgx.NamedArgs{"orgId": orgID, "since": since, "until": time.Now(), "limit": limit, "offset": offset})
	if err != nil {
		return nil, eventErr("ListEventsSince", err)
	}
	found, err := pgx.CollectRows(rows, scanEvent)
	if err != nil {
		return nil, eventErr("ListEventsSince", err)
	}
	return found, nil
}
