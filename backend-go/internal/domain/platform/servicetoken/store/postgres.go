package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/servicetoken/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, name, scopes, permissions, "lastUsed", "expiresAt", "secretHash", "encryptedKey", iv, tag,
	"createdAt", "updatedAt", "createdBy", "projectId", "expiryNotificationSent"`

func scan(row pgx.Row) (*models.Token, error) {
	var (
		r           models.Record
		scopes      []byte
		permissions []string
		lastUsed    *time.Time
		expiresAt   *time.Time
	)
	err := row.Scan(&r.ID, &r.Name, &scopes, &permissions, &lastUsed, &expiresAt, &r.SecretHash, &r.EncryptedKey, &r.IV, &r.Tag,
		&r.CreatedAt, &r.UpdatedAt, &r.CreatedBy, &r.ProjectID, &r.ExpiryNotificationSent)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // a missing row is not an error
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(scopes, &r.Scopes); err != nil {
		return nil, err
	}
	for _, permission := range permissions {
		r.Permissions = append(r.Permissions, models.Permission(permission))
	}
	r.LastUsed, r.ExpiresAt = lastUsed, expiresAt
	return models.Restore(r), nil
}

func (s *postgres) find(ctx context.Context, q pg.Querier, sql string, args pgx.NamedArgs, doing string) (*models.Token, error) {
	token, err := scan(q.QueryRow(ctx, sql, args))
	if err != nil {
		return nil, errutil.DatabaseErr("%s", doing).WithErr(err)
	}
	return token, nil
}

func (s *postgres) FindByID(ctx context.Context, id string) (*models.Token, error) {
	return s.find(ctx, s.conn.Reader(pgtx.Replica), `SELECT `+columns+` FROM service_tokens WHERE id = @id`,
		pgx.NamedArgs{"id": id}, "Find service token")
}

func (s *postgres) Insert(ctx context.Context, token *models.Token) (*models.Token, error) {
	r := token.Record()
	scopes, err := json.Marshal(r.Scopes)
	if err != nil {
		return nil, errutil.DatabaseErr("Create service token").WithErr(err)
	}
	permissions := make([]string, 0, len(r.Permissions))
	for _, permission := range r.Permissions {
		permissions = append(permissions, string(permission))
	}
	return s.find(ctx, s.conn.Writer(), `
		INSERT INTO service_tokens (id, name, scopes, permissions, "expiresAt", "secretHash", "encryptedKey", iv, tag, "createdBy", "projectId")
		VALUES (@id, @name, @scopes::jsonb, @permissions, @expiresAt, @secretHash, @encryptedKey, @iv, @tag, @createdBy, @projectId)
		RETURNING `+columns,
		pgx.NamedArgs{
			"id": r.ID, "name": r.Name, "scopes": string(scopes), "permissions": permissions, "expiresAt": r.ExpiresAt,
			"secretHash": r.SecretHash, "encryptedKey": r.EncryptedKey, "iv": r.IV, "tag": r.Tag,
			"createdBy": r.CreatedBy, "projectId": r.ProjectID,
		}, "Create service token")
}

func (s *postgres) DeleteByID(ctx context.Context, id string) (*models.Token, error) {
	return s.find(ctx, s.conn.Writer(), `DELETE FROM service_tokens WHERE id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": id}, "Delete service token")
}

func (s *postgres) CountByProjectOnPrimary(ctx context.Context, projectID string) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT COUNT(DISTINCT id) FROM service_tokens WHERE "projectId" = @projectId`,
		pgx.NamedArgs{"projectId": projectID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Count service tokens").WithErr(err)
	}
	return count, nil
}
