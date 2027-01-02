package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type bindings struct{ conn pgtx.Conn }

func NewPostgresBindings(conn pgtx.Conn) Bindings { return &bindings{conn: conn} }

// resourceColumn is the foreign-key column of resource_auth_methods per resource type.
func resourceColumn(t models.ResourceType) string {
	switch t {
	case models.ResourceGateway:
		return `"gatewayId"`
	case models.ResourceRelay:
		return `"relayId"`
	case models.ResourceKmip:
		return `"kmipServerId"`
	case models.ResourceAgentVaultProxy:
		return `"agentVaultProxyId"`
	}
	return ""
}

func isUUID(s string) bool {
	_, err := uuid.Parse(s)
	return err == nil
}

func (s *bindings) FindByResource(ctx context.Context, resource models.ResourceRef) (*models.Binding, error) {
	column := resourceColumn(resource.Type)
	if column == "" || !isUUID(resource.ID) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Bindings
	}
	binding := models.Binding{Resource: resource}
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT id::text, method FROM resource_auth_methods WHERE `+column+` = @id`,
		pgx.NamedArgs{"id": resource.ID}).Scan(&binding.ID, &binding.Method)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Bindings
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find resource auth method").WithErrf("FindByResource(%s=%s): %w", resource.Type, resource.ID, err)
	}
	return &binding, nil
}

type enrollmentTokens struct{ conn pgtx.Conn }

func NewPostgresEnrollmentTokens(conn pgtx.Conn) EnrollmentTokens {
	return &enrollmentTokens{conn: conn}
}

type tokenRow struct {
	ID        string    `db:"id"`
	OrgID     string    `db:"orgId"`
	BindingID string    `db:"authMethodId"`
	TokenHash string    `db:"tokenHash"`
	TTL       int       `db:"ttl"`
	ExpiresAt time.Time `db:"expiresAt"`
	CreatedAt time.Time `db:"createdAt"`
	UpdatedAt time.Time `db:"updatedAt"`
}

func (s *enrollmentTokens) FindByHash(ctx context.Context, tokenHash string) (*models.EnrollmentToken, error) {
	// Primary: a token is usually presented seconds after it is minted.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT id::text AS id, "orgId"::text AS "orgId", "authMethodId"::text AS "authMethodId", "tokenHash", ttl, "expiresAt", "createdAt", "updatedAt"
		FROM resource_token_auths WHERE "tokenHash" = @tokenHash LIMIT 1`, pgx.NamedArgs{"tokenHash": tokenHash})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find enrollment token").WithErrf("FindByHash: %w", err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[tokenRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see EnrollmentTokens
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find enrollment token").WithErrf("FindByHash: %w", err)
	}
	return models.RestoreEnrollmentToken(&models.EnrollmentTokenRecord{
		ID: r.ID, OrgID: r.OrgID, BindingID: r.BindingID, TokenHash: r.TokenHash, TTL: r.TTL,
		ExpiresAt: r.ExpiresAt, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}), nil
}

func (s *enrollmentTokens) HasPending(ctx context.Context, bindingID string) (bool, error) {
	if !isUUID(bindingID) {
		return false, nil
	}
	var exists bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM resource_token_auths WHERE "authMethodId" = @bindingId)`,
		pgx.NamedArgs{"bindingId": bindingID}).Scan(&exists)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to check enrollment token").WithErrf("HasPending(bindingId=%s): %w", bindingID, err)
	}
	return exists, nil
}

func (s *enrollmentTokens) Insert(ctx context.Context, token *models.EnrollmentToken) error {
	rec := token.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO resource_token_auths (id, "orgId", "authMethodId", "tokenHash", ttl, "expiresAt", "createdAt", "updatedAt")
		VALUES (@id, @orgId, @bindingId, @tokenHash, @ttl, @expiresAt, @createdAt, @updatedAt)`,
		pgx.NamedArgs{
			"id": rec.ID, "orgId": rec.OrgID, "bindingId": rec.BindingID, "tokenHash": rec.TokenHash, "ttl": rec.TTL,
			"expiresAt": rec.ExpiresAt, "createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt,
		})
	if err != nil {
		return errutil.DatabaseErr("Failed to create enrollment token").WithErrf("Insert(bindingId=%s): %w", rec.BindingID, err)
	}
	return nil
}

func (s *enrollmentTokens) DeleteByID(ctx context.Context, id string) (bool, error) {
	if !isUUID(id) {
		return false, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM resource_token_auths WHERE id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return false, errutil.DatabaseErr("Failed to delete enrollment token").WithErrf("DeleteByID(id=%s): %w", id, err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *enrollmentTokens) DeleteForBinding(ctx context.Context, bindingID string) (int, error) {
	if !isUUID(bindingID) {
		return 0, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM resource_token_auths WHERE "authMethodId" = @bindingId`, pgx.NamedArgs{"bindingId": bindingID})
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to delete enrollment tokens").WithErrf("DeleteForBinding(bindingId=%s): %w", bindingID, err)
	}
	return int(tag.RowsAffected()), nil
}
