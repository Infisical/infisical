package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

const columns = `id, identifier, name, type, "accessType", "encryptedSecret", password, "expiresAt",
	"expiresAfterViews", "lastViewedAt", "userId", "identityId", "orgId", "authorizedEmails",
	COALESCE("allowExternalEmails", false), "createdAt", "updatedAt"`

func scan(row pgx.Row) (*models.SharedSecret, error) {
	var rec models.Record
	var kind, access string
	var emails []byte
	err := row.Scan(&rec.ID, &rec.Identifier, &rec.Name, &kind, &access, &rec.EncryptedSecret, &rec.PasswordHash,
		&rec.ExpiresAt, &rec.ExpiresAfterViews, &rec.LastViewedAt, &rec.UserID, &rec.IdentityID, &rec.OrgID, &emails,
		&rec.AllowExternalEmails, &rec.CreatedAt, &rec.UpdatedAt)
	if err != nil {
		return nil, err
	}
	rec.Type, rec.AccessType = models.Type(kind), models.AccessType(access)
	if len(emails) > 0 && string(emails) != "null" {
		if err := json.Unmarshal(emails, &rec.AuthorizedEmails); err != nil {
			return nil, fmt.Errorf("decode authorizedEmails: %w", err)
		}
	}
	return models.Restore(rec), nil
}

func one(row pgx.Row, what string) (*models.SharedSecret, error) {
	secret, err := scan(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to %s shared secret", what).WithErrf("secretsharing.%s: %w", what, err)
	}
	return secret, nil
}

func (p *Postgres) Create(ctx context.Context, rec models.Record) (*models.SharedSecret, error) {
	var emails []byte
	if len(rec.AuthorizedEmails) > 0 {
		emails, _ = json.Marshal(rec.AuthorizedEmails)
	}
	row := p.conn.Writer().QueryRow(ctx, `
		INSERT INTO secret_sharing (identifier, name, type, "accessType", "encryptedSecret", password, "expiresAt",
			"expiresAfterViews", "userId", "identityId", "orgId", "authorizedEmails", "allowExternalEmails")
		VALUES (@identifier, @name, @type, @accessType, @encryptedSecret, @password, @expiresAt,
			@expiresAfterViews, @userId, @identityId, @orgId, @authorizedEmails::json, @allowExternalEmails)
		RETURNING `+columns, pgx.NamedArgs{
		"identifier": rec.Identifier, "name": rec.Name, "type": string(rec.Type), "accessType": string(rec.AccessType),
		"encryptedSecret": rec.EncryptedSecret, "password": rec.PasswordHash, "expiresAt": rec.ExpiresAt,
		"expiresAfterViews": rec.ExpiresAfterViews, "userId": rec.UserID, "identityId": rec.IdentityID,
		"orgId": rec.OrgID, "authorizedEmails": nullableJSON(emails), "allowExternalEmails": rec.AllowExternalEmails,
	})
	secret, err := scan(row)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create shared secret").WithErrf("secretsharing.Create: %w", err)
	}
	return secret, nil
}

func nullableJSON(b []byte) *string {
	if b == nil {
		return nil
	}
	s := string(b)
	return &s
}

// FindShare reads the primary: the access path runs it under the share's lock, and a replica could
// still show a view that was already used up.
func (p *Postgres) FindShare(ctx context.Context, identifier string, typed bool) (*models.SharedSecret, error) {
	query := `SELECT ` + columns + ` FROM secret_sharing WHERE identifier = @identifier`
	if typed {
		query += ` AND type = 'share'`
	}
	return one(p.conn.Reader(pgtx.Primary).QueryRow(ctx, query+` LIMIT 1`, pgx.NamedArgs{"identifier": identifier}), "find")
}

func ownerFilter(owner Owner) (string, pgx.NamedArgs) {
	where := `"orgId" = @orgId AND type = @type`
	args := pgx.NamedArgs{"orgId": owner.OrgID, "type": string(owner.Type)}
	switch {
	case owner.UserID != nil:
		where += ` AND "userId" = @userId`
		args["userId"] = *owner.UserID
	case owner.IdentityID != nil:
		where += ` AND "identityId" = @identityId`
		args["identityId"] = *owner.IdentityID
	}
	return where, args
}

func (p *Postgres) ListByOwner(ctx context.Context, owner Owner, offset, limit int) ([]*models.SharedSecret, error) {
	where, args := ownerFilter(owner)
	args["offset"], args["limit"] = offset, limit
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM secret_sharing WHERE `+where+
		` ORDER BY "createdAt" DESC OFFSET @offset LIMIT @limit`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list shared secrets").WithErrf("secretsharing.ListByOwner: %w", err)
	}
	defer rows.Close()
	var out []*models.SharedSecret
	for rows.Next() {
		secret, err := scan(rows)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to list shared secrets").WithErrf("secretsharing.ListByOwner: %w", err)
		}
		out = append(out, secret)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to list shared secrets").WithErrf("secretsharing.ListByOwner: %w", err)
	}
	return out, nil
}

func (p *Postgres) CountByOwner(ctx context.Context, owner Owner) (int, error) {
	where, args := ownerFilter(owner)
	var n int
	if err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(*) FROM secret_sharing WHERE `+where, args).Scan(&n); err != nil {
		return 0, errutil.DatabaseErr("Count all user-org shared secrets").WithErrf("secretsharing.CountByOwner: %w", err)
	}
	return n, nil
}

func (p *Postgres) Scrub(ctx context.Context, id uuid.UUID) error {
	_, err := p.conn.Writer().Exec(ctx, `UPDATE secret_sharing SET "encryptedValue" = '', iv = '', tag = '',
		"encryptedSecret" = NULL, "updatedAt" = now() WHERE id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return errutil.DatabaseErr("Soft Delete Shared Secret").WithErrf("secretsharing.Scrub(%s): %w", id, err)
	}
	return nil
}

func (p *Postgres) RecordView(ctx context.Context, id uuid.UUID) error {
	_, err := p.conn.Writer().Exec(ctx, `UPDATE secret_sharing SET "lastViewedAt" = now(), "updatedAt" = now(),
		"expiresAfterViews" = CASE WHEN COALESCE("expiresAfterViews", 0) <> 0 THEN "expiresAfterViews" - 1 ELSE "expiresAfterViews" END
		WHERE id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return errutil.DatabaseErr("Failed to update shared secret").WithErrf("secretsharing.RecordView(%s): %w", id, err)
	}
	return nil
}

func (p *Postgres) Delete(ctx context.Context, id uuid.UUID) (*models.SharedSecret, error) {
	return one(p.conn.Writer().QueryRow(ctx, `DELETE FROM secret_sharing WHERE id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": id}), "delete")
}

func (p *Postgres) LockAccess(ctx context.Context, publicID string) error {
	if err := p.conn.LockID(ctx, keystore.AdvisoryLockHashText("access-shared-secret:"+publicID)); err != nil {
		return errutil.DatabaseErr("Failed to access shared secret").WithErrf("secretsharing.LockAccess: %w", err)
	}
	return nil
}

func (p *Postgres) FindAsset(ctx context.Context, orgID uuid.UUID, assetType models.AssetType) (*models.Asset, error) {
	var asset models.Asset
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "contentType", data FROM organization_assets
		WHERE "orgId" = @orgId AND "assetType" = @assetType LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "assetType": string(assetType)}).Scan(&asset.ContentType, &asset.Data)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find organization asset").WithErrf("secretsharing.FindAsset: %w", err)
	}
	return &asset, nil
}

func (p *Postgres) ListAssetTypes(ctx context.Context, orgID uuid.UUID) ([]models.AssetType, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT "assetType" FROM organization_assets
		WHERE "orgId" = @orgId AND "assetType" = ANY(@types)`,
		pgx.NamedArgs{"orgId": orgID, "types": []string{string(models.AssetBrandLogo), string(models.AssetBrandFavicon)}})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization assets").WithErrf("secretsharing.ListAssetTypes: %w", err)
	}
	types, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization assets").WithErrf("secretsharing.ListAssetTypes: %w", err)
	}
	out := make([]models.AssetType, len(types))
	for i, t := range types {
		out[i] = models.AssetType(t)
	}
	return out, nil
}

func (p *Postgres) UpsertAsset(ctx context.Context, orgID uuid.UUID, assetType models.AssetType, asset models.Asset) error {
	args := pgx.NamedArgs{"orgId": orgID, "assetType": string(assetType), "data": asset.Data,
		"contentType": asset.ContentType, "size": len(asset.Data)}
	tag, err := p.conn.Writer().Exec(ctx, `UPDATE organization_assets SET data = @data, "contentType" = @contentType,
		size = @size, "updatedAt" = now()
		WHERE id = (SELECT id FROM organization_assets WHERE "orgId" = @orgId AND "assetType" = @assetType LIMIT 1)`, args)
	if err == nil && tag.RowsAffected() == 0 {
		_, err = p.conn.Writer().Exec(ctx, `INSERT INTO organization_assets ("orgId", "assetType", data, "contentType", size)
			VALUES (@orgId, @assetType, @data, @contentType, @size)`, args)
	}
	if err != nil {
		return errutil.DatabaseErr("Failed to save organization asset").WithErrf("secretsharing.UpsertAsset: %w", err)
	}
	return nil
}

func (p *Postgres) DeleteAssets(ctx context.Context, orgID uuid.UUID, assetType models.AssetType) error {
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM organization_assets WHERE "orgId" = @orgId AND "assetType" = @assetType`,
		pgx.NamedArgs{"orgId": orgID, "assetType": string(assetType)}); err != nil {
		return errutil.DatabaseErr("Failed to delete organization asset").WithErrf("secretsharing.DeleteAssets: %w", err)
	}
	return nil
}
