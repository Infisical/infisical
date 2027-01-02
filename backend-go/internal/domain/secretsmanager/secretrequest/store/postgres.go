package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// TODO(port): secret-approvals-sharing owns secret_sharing; this store touches only rows of type request,
// plus the by-ID lookup and delete the TS request routes perform.
type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the secret_sharing table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `s.id, s."encryptedValue", s.iv, s.tag, s."hashedHex", s."expiresAt", s."userId", s."orgId",
	s."createdAt", s."updatedAt", s."expiresAfterViews", s."accessType", s.name, s."lastViewedAt", s.password,
	s."encryptedSecret", s.identifier, s.type, s."authorizedEmails", s."identityId", s."allowExternalEmails"`

type row struct {
	ID                  uuid.UUID       `db:"id"`
	EncryptedValue      *string         `db:"encryptedValue"`
	IV                  *string         `db:"iv"`
	Tag                 *string         `db:"tag"`
	HashedHex           *string         `db:"hashedHex"`
	ExpiresAt           time.Time       `db:"expiresAt"`
	UserID              *uuid.UUID      `db:"userId"`
	OrgID               *uuid.UUID      `db:"orgId"`
	CreatedAt           time.Time       `db:"createdAt"`
	UpdatedAt           time.Time       `db:"updatedAt"`
	ExpiresAfterViews   *int            `db:"expiresAfterViews"`
	AccessType          string          `db:"accessType"`
	Name                *string         `db:"name"`
	LastViewedAt        *time.Time      `db:"lastViewedAt"`
	Password            *string         `db:"password"`
	EncryptedSecret     []byte          `db:"encryptedSecret"`
	Identifier          *string         `db:"identifier"`
	Type                string          `db:"type"`
	AuthorizedEmails    json.RawMessage `db:"authorizedEmails"`
	IdentityID          *uuid.UUID      `db:"identityId"`
	AllowExternalEmails *bool           `db:"allowExternalEmails"`
}

type requesterRow struct {
	row
	OrgName            *string `db:"orgName"`
	RequesterFirstName *string `db:"requesterFirstName"`
	RequesterLastName  *string `db:"requesterLastName"`
	RequesterUsername  *string `db:"requesterUsername"`
}

func (r *row) record() models.Record {
	return models.Record{
		ID: r.ID, EncryptedValue: r.EncryptedValue, IV: r.IV, Tag: r.Tag, HashedHex: r.HashedHex, ExpiresAt: r.ExpiresAt,
		UserID: r.UserID, OrgID: r.OrgID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		ExpiresAfterViews: r.ExpiresAfterViews, AccessType: models.AccessType(r.AccessType), Name: r.Name,
		LastViewedAt: r.LastViewedAt, Password: r.Password, EncryptedSecret: r.EncryptedSecret, Identifier: r.Identifier,
		Type: r.Type, AuthorizedEmails: r.AuthorizedEmails, IdentityID: r.IdentityID, AllowExternalEmails: r.AllowExternalEmails,
	}
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query secret requests").WithErrf("%s: %w", op, err)
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Request, error) {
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
	return models.Restore(r.record()), nil
}

func (s *postgres) Create(ctx context.Context, req *models.Request) (*models.Request, error) {
	rec := req.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO secret_sharing AS s (id, type, "userId", "orgId", name, "encryptedSecret", "accessType", "expiresAt")
		VALUES (@id, @type, @userId, @orgId, @name, NULL, @accessType, @expiresAt)
		RETURNING `+columns, pgx.NamedArgs{
		"id": rec.ID, "type": rec.Type, "userId": rec.UserID, "orgId": rec.OrgID, "name": rec.Name,
		"accessType": string(rec.AccessType), "expiresAt": rec.ExpiresAt,
	})
	return one(rows, err, "secretrequest.Create")
}

func (s *postgres) FindRequest(ctx context.Context, id string) (*models.Request, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+columns+`, o.name AS "orgName", u."firstName" AS "requesterFirstName",
			u."lastName" AS "requesterLastName", u.username AS "requesterUsername"
		FROM secret_sharing s
		LEFT JOIN organizations o ON o.id = s."orgId"
		LEFT JOIN users u ON u.id = s."userId"
		WHERE s.id = @id AND s.type = @type`, pgx.NamedArgs{"id": id, "type": models.TypeRequest})
	if err != nil {
		return nil, dbErr("secretrequest.FindRequest", err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[requesterRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("secretrequest.FindRequest", err)
	}
	rec := r.record()
	rec.Requester = &models.Requester{
		OrganizationName: deref(r.OrgName), FirstName: r.RequesterFirstName, LastName: r.RequesterLastName,
		Username: deref(r.RequesterUsername),
	}
	return models.Restore(rec), nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (s *postgres) FindAny(ctx context.Context, id string) (*models.Request, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM secret_sharing s WHERE s.id = @id`,
		pgx.NamedArgs{"id": id})
	return one(rows, err, "secretrequest.FindAny")
}

func ownerFilter(owner models.Owner) string {
	if owner.IsIdentity {
		return `s."identityId" = @ownerId`
	}
	return `s."userId" = @ownerId`
}

func (s *postgres) ListByOwner(ctx context.Context, orgID string, owner models.Owner, offset, limit int) ([]*models.Request, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+columns+` FROM secret_sharing s
		WHERE `+ownerFilter(owner)+` AND s."orgId" = @orgId AND s.type = @type
		ORDER BY s."createdAt" DESC OFFSET @offset LIMIT @limit`, pgx.NamedArgs{
		"ownerId": owner.ID, "orgId": orgID, "type": models.TypeRequest, "offset": offset, "limit": limit,
	})
	if err != nil {
		return nil, dbErr("secretrequest.ListByOwner", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr("secretrequest.ListByOwner", err)
	}
	out := make([]*models.Request, 0, len(found))
	for i := range found {
		out = append(out, models.Restore(found[i].record()))
	}
	return out, nil
}

func (s *postgres) CountByOwner(ctx context.Context, orgID string, owner models.Owner) (int, error) {
	var n int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT count(*) FROM secret_sharing s
		WHERE `+ownerFilter(owner)+` AND s."orgId" = @orgId AND s.type = @type`, pgx.NamedArgs{
		"ownerId": owner.ID, "orgId": orgID, "type": models.TypeRequest,
	}).Scan(&n)
	if err != nil {
		return 0, dbErr("secretrequest.CountByOwner", err)
	}
	return n, nil
}

func (s *postgres) SetValue(ctx context.Context, id string, encryptedSecret []byte) (*models.Request, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE secret_sharing AS s SET "encryptedSecret" = @secret, "updatedAt" = now()
		WHERE s.id = @id AND s."encryptedSecret" IS NULL RETURNING `+columns, pgx.NamedArgs{"id": id, "secret": encryptedSecret})
	return one(rows, err, "secretrequest.SetValue")
}

func (s *postgres) ClearValue(ctx context.Context, id string, encryptedSecret []byte) error {
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE secret_sharing SET "encryptedSecret" = NULL WHERE id = @id AND "encryptedSecret" = @secret`,
		pgx.NamedArgs{"id": id, "secret": encryptedSecret})
	if err != nil {
		return dbErr("secretrequest.ClearValue", err)
	}
	return nil
}

func (s *postgres) Delete(ctx context.Context, id string) (*models.Request, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM secret_sharing AS s WHERE s.id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": id})
	return one(rows, err, "secretrequest.Delete")
}
