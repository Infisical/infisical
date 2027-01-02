package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type clientSecretPostgres struct{ conn pgtx.Conn }

func NewClientSecretPostgres(conn pgtx.Conn) ClientSecretStore {
	return &clientSecretPostgres{conn: conn}
}

const clientSecretColumns = `id, "identityUAId", description, "clientSecretPrefix", "clientSecretHash", "clientSecretLastUsedAt",
	"clientSecretNumUses", "clientSecretNumUsesLimit", "clientSecretTTL", "isClientSecretRevoked", "createdAt", "updatedAt"`

// A client secret is spent once it reached its use limit or outlived its TTL; the TTL counts up to the cap.
const clientSecretSpent = `(("clientSecretNumUsesLimit" > 0 AND "clientSecretNumUses" >= "clientSecretNumUsesLimit")
	OR ("clientSecretTTL" > 0 AND "createdAt" + make_interval(secs => LEAST("clientSecretTTL", @maxTTL)) < NOW()))`

type clientSecretRow struct {
	ID              string     `db:"id"`
	UniversalAuthID string     `db:"identityUAId"`
	Description     string     `db:"description"`
	Prefix          string     `db:"clientSecretPrefix"`
	Hash            string     `db:"clientSecretHash"`
	LastUsedAt      *time.Time `db:"clientSecretLastUsedAt"`
	NumUses         int64      `db:"clientSecretNumUses"`
	NumUsesLimit    int64      `db:"clientSecretNumUsesLimit"`
	TTL             int64      `db:"clientSecretTTL"`
	Revoked         bool       `db:"isClientSecretRevoked"`
	CreatedAt       time.Time  `db:"createdAt"`
	UpdatedAt       time.Time  `db:"updatedAt"`
}

func (r *clientSecretRow) model() *models.ClientSecret {
	return models.RestoreClientSecret(models.ClientSecretRecord{
		ID: r.ID, UniversalAuthID: r.UniversalAuthID, Description: r.Description, Prefix: r.Prefix, Hash: r.Hash,
		LastUsedAt: r.LastUsedAt, NumUses: r.NumUses, NumUsesLimit: r.NumUsesLimit, TTL: r.TTL, Revoked: r.Revoked,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func clientSecretErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query identity client secrets").WithErrf("%s: %w", op, err)
}

func collectClientSecret(rows pgx.Rows, op string) (*models.ClientSecret, error) {
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[clientSecretRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, clientSecretErr(op, err)
	}
	return r.model(), nil
}

func (s *clientSecretPostgres) reader(primary bool) pg.Querier {
	if primary {
		return s.conn.Reader(pgtx.Primary)
	}
	return s.conn.Reader(pgtx.Replica)
}

func (s *clientSecretPostgres) Insert(ctx context.Context, secret *models.ClientSecret) (*models.ClientSecret, error) {
	r := secret.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO identity_ua_client_secrets (id, "identityUAId", description, "clientSecretPrefix", "clientSecretHash", "clientSecretLastUsedAt",
			"clientSecretNumUses", "clientSecretNumUsesLimit", "clientSecretTTL", "isClientSecretRevoked")
		VALUES (@id, @universalAuthId, @description, @prefix, @hash, @lastUsedAt, @numUses, @numUsesLimit, @ttl, @revoked)
		RETURNING `+clientSecretColumns,
		pgx.NamedArgs{"id": r.ID, "universalAuthId": r.UniversalAuthID, "description": r.Description, "prefix": r.Prefix, "hash": r.Hash,
			"lastUsedAt": r.LastUsedAt, "numUses": r.NumUses, "numUsesLimit": r.NumUsesLimit, "ttl": r.TTL, "revoked": r.Revoked})
	if err != nil {
		return nil, clientSecretErr("clientSecret.Insert", err)
	}
	return collectClientSecret(rows, "clientSecret.Insert")
}

func (s *clientSecretPostgres) FindByID(ctx context.Context, id, universalAuthID string, primary bool) (*models.ClientSecret, error) {
	if !isUUID(id) {
		return nil, nil
	}
	rows, err := s.reader(primary).Query(ctx, `SELECT `+clientSecretColumns+` FROM identity_ua_client_secrets WHERE id = @id AND "identityUAId" = @universalAuthId`,
		pgx.NamedArgs{"id": id, "universalAuthId": universalAuthID})
	if err != nil {
		return nil, clientSecretErr("clientSecret.FindByID", err)
	}
	return collectClientSecret(rows, "clientSecret.FindByID")
}

func (s *clientSecretPostgres) ListActive(ctx context.Context, universalAuthID string, prefix *string, primary bool) ([]*models.ClientSecret, error) {
	rows, err := s.reader(primary).Query(ctx, `
		SELECT `+clientSecretColumns+` FROM identity_ua_client_secrets
		WHERE "identityUAId" = @universalAuthId AND "isClientSecretRevoked" = false
			AND (@prefix::text IS NULL OR "clientSecretPrefix" = @prefix::text)`,
		pgx.NamedArgs{"universalAuthId": universalAuthID, "prefix": prefix})
	if err != nil {
		return nil, clientSecretErr("clientSecret.ListActive", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[clientSecretRow])
	if err != nil {
		return nil, clientSecretErr("clientSecret.ListActive", err)
	}
	secrets := make([]*models.ClientSecret, 0, len(found))
	for i := range found {
		secrets = append(secrets, found[i].model())
	}
	return secrets, nil
}

func (s *clientSecretPostgres) CountLive(ctx context.Context, universalAuthID string, primary bool) (int, error) {
	var count int
	err := s.reader(primary).QueryRow(ctx, `
		SELECT count(id) FROM identity_ua_client_secrets
		WHERE "identityUAId" = @universalAuthId AND "isClientSecretRevoked" = false AND NOT `+clientSecretSpent,
		pgx.NamedArgs{"universalAuthId": universalAuthID, "maxTTL": models.MaxClientSecretTTLSeconds}).Scan(&count)
	if err != nil {
		return 0, clientSecretErr("clientSecret.CountLive", err)
	}
	return count, nil
}

func (s *clientSecretPostgres) Update(ctx context.Context, secret *models.ClientSecret) (*models.ClientSecret, error) {
	r := secret.Record()
	rows, err := s.conn.Writer().Query(ctx, `UPDATE identity_ua_client_secrets SET "isClientSecretRevoked" = @revoked WHERE id = @id RETURNING `+clientSecretColumns,
		pgx.NamedArgs{"id": r.ID, "revoked": r.Revoked})
	if err != nil {
		return nil, clientSecretErr("clientSecret.Update", err)
	}
	return collectClientSecret(rows, "clientSecret.Update")
}

func (s *clientSecretPostgres) RecordUse(ctx context.Context, clientSecretID string, now time.Time) error {
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE identity_ua_client_secrets SET "clientSecretLastUsedAt" = @now, "clientSecretNumUses" = "clientSecretNumUses" + 1 WHERE id = @id`,
		pgx.NamedArgs{"id": clientSecretID, "now": now})
	if err != nil {
		return clientSecretErr("clientSecret.RecordUse", err)
	}
	return nil
}

func (s *clientSecretPostgres) DeleteExpiredBatch(ctx context.Context, limit int) (int, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM identity_ua_client_secrets WHERE id IN (
			SELECT id FROM identity_ua_client_secrets WHERE "isClientSecretRevoked" = true OR `+clientSecretSpent+` LIMIT @limit)`,
		pgx.NamedArgs{"limit": limit, "maxTTL": models.MaxClientSecretTTLSeconds})
	if err != nil {
		return 0, clientSecretErr("clientSecret.DeleteExpiredBatch", err)
	}
	return int(tag.RowsAffected()), nil
}
