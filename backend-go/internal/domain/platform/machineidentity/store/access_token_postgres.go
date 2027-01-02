package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const pruneStatementTimeoutMs = 10 * 60 * 1000

type accessTokenPostgres struct{ conn pgtx.Conn }

func NewAccessTokenPostgres(conn pgtx.Conn) AccessTokenStore { return &accessTokenPostgres{conn: conn} }

const accessTokenColumns = `t.id, t."identityId", t."authMethod", t."subOrganizationId", t.name, t."accessTokenTTL", t."accessTokenMaxTTL",
	t."accessTokenNumUses", t."accessTokenNumUsesLimit", t."accessTokenPeriod", t."accessTokenLastUsedAt", t."accessTokenLastRenewedAt",
	t."isAccessTokenRevoked", t."identityUAClientSecretId", t."createdAt", t."updatedAt", t.xmin::text AS version`

type accessTokenRow struct {
	ID             string     `db:"id"`
	IdentityID     string     `db:"identityId"`
	AuthMethod     string     `db:"authMethod"`
	SubOrgID       *string    `db:"subOrganizationId"`
	Name           *string    `db:"name"`
	TTL            int64      `db:"accessTokenTTL"`
	MaxTTL         int64      `db:"accessTokenMaxTTL"`
	NumUses        int64      `db:"accessTokenNumUses"`
	NumUsesLimit   int64      `db:"accessTokenNumUsesLimit"`
	Period         int64      `db:"accessTokenPeriod"`
	LastUsedAt     *time.Time `db:"accessTokenLastUsedAt"`
	LastRenewedAt  *time.Time `db:"accessTokenLastRenewedAt"`
	Revoked        bool       `db:"isAccessTokenRevoked"`
	ClientSecretID *string    `db:"identityUAClientSecretId"`
	CreatedAt      time.Time  `db:"createdAt"`
	UpdatedAt      time.Time  `db:"updatedAt"`
	Version        string     `db:"version"`
}

func (r *accessTokenRow) model() *models.AccessToken {
	return models.RestoreAccessToken(models.AccessTokenRecord{
		ID: r.ID, IdentityID: r.IdentityID, AuthMethod: auth.IdentityAuthMethod(r.AuthMethod), SubOrganizationID: r.SubOrgID,
		Name: r.Name, TTL: r.TTL, MaxTTL: r.MaxTTL, NumUses: r.NumUses, NumUsesLimit: r.NumUsesLimit, Period: r.Period,
		LastUsedAt: r.LastUsedAt, LastRenewedAt: r.LastRenewedAt, Revoked: r.Revoked, ClientSecretID: r.ClientSecretID,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, Version: r.Version,
	})
}

func accessTokenErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query identity access tokens").WithErrf("%s: %w", op, err)
}

func oneAccessToken(rows pgx.Rows, queryErr error, op string) (*models.AccessToken, error) {
	if queryErr != nil {
		return nil, accessTokenErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[accessTokenRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see package doc
	}
	if err != nil {
		return nil, accessTokenErr(op, err)
	}
	return r.model(), nil
}

func isUUID(s string) bool { return uuid.Validate(s) == nil }

func (s *accessTokenPostgres) Insert(ctx context.Context, token *models.AccessToken) error {
	r := token.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO identity_access_tokens (id, "identityId", "authMethod", "subOrganizationId", name, "accessTokenTTL", "accessTokenMaxTTL",
			"accessTokenNumUses", "accessTokenNumUsesLimit", "accessTokenPeriod", "accessTokenLastUsedAt", "accessTokenLastRenewedAt",
			"isAccessTokenRevoked", "identityUAClientSecretId", "createdAt", "updatedAt")
		VALUES (@id, @identityId, @authMethod, @subOrgId, @name, @ttl, @maxTtl, @numUses, @numUsesLimit, @period, @lastUsedAt, @lastRenewedAt,
			@revoked, @clientSecretId, @createdAt, @updatedAt)`,
		pgx.NamedArgs{
			"id": r.ID, "identityId": r.IdentityID, "authMethod": string(r.AuthMethod), "subOrgId": r.SubOrganizationID, "name": r.Name,
			"ttl": r.TTL, "maxTtl": r.MaxTTL, "numUses": r.NumUses, "numUsesLimit": r.NumUsesLimit, "period": r.Period,
			"lastUsedAt": r.LastUsedAt, "lastRenewedAt": r.LastRenewedAt, "revoked": r.Revoked, "clientSecretId": r.ClientSecretID,
			"createdAt": r.CreatedAt, "updatedAt": r.UpdatedAt,
		})
	if err != nil {
		return accessTokenErr("accesstoken.Insert", err)
	}
	return nil
}

func (s *accessTokenPostgres) FindByID(ctx context.Context, tokenID string) (*AccessTokenWithIdentity, error) {
	if !isUUID(tokenID) {
		return nil, nil //nolint:nilnil // absent row
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+accessTokenColumns+`, i."orgId" AS "identityOrgId", i.name AS "identityName"
		FROM identity_access_tokens t JOIN identities i ON i.id = t."identityId" WHERE t.id = @id`, pgx.NamedArgs{"id": tokenID})
	if err != nil {
		return nil, accessTokenErr("accesstoken.FindByID", err)
	}
	type joined struct {
		accessTokenRow
		IdentityOrgID string `db:"identityOrgId"`
		IdentityName  string `db:"identityName"`
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[joined])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row
	}
	if err != nil {
		return nil, accessTokenErr("accesstoken.FindByID", err)
	}
	return &AccessTokenWithIdentity{Token: r.model(), IdentityOrgID: r.IdentityOrgID, IdentityName: r.IdentityName}, nil
}

func (s *accessTokenPostgres) FindForAuthMethod(ctx context.Context, tokenID string, method auth.IdentityAuthMethod, activeOnly bool) (*models.AccessToken, error) {
	if !isUUID(tokenID) {
		return nil, nil //nolint:nilnil // absent row
	}
	// On the primary: a rename or revoke saves over the version read here.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT `+accessTokenColumns+` FROM identity_access_tokens t
		WHERE t.id = @id AND t."authMethod" = @method AND (NOT @activeOnly OR t."isAccessTokenRevoked" = false)`,
		pgx.NamedArgs{"id": tokenID, "method": string(method), "activeOnly": activeOnly})
	return oneAccessToken(rows, err, "accesstoken.FindForAuthMethod")
}

func (s *accessTokenPostgres) ListForAuthMethod(ctx context.Context, identityID string, method auth.IdentityAuthMethod, offset, limit int) ([]*models.AccessToken, int, error) {
	if !isUUID(identityID) {
		return nil, 0, nil
	}
	args := pgx.NamedArgs{"identityId": identityID, "method": string(method), "offset": offset, "limit": limit}
	db := s.conn.Reader(pgtx.Replica)
	rows, err := db.Query(ctx, `
		SELECT `+accessTokenColumns+` FROM identity_access_tokens t
		WHERE t."identityId" = @identityId AND t."authMethod" = @method
		ORDER BY t."updatedAt" DESC, t.id DESC OFFSET @offset LIMIT @limit`, args)
	if err != nil {
		return nil, 0, accessTokenErr("accesstoken.ListForAuthMethod", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[accessTokenRow])
	if err != nil {
		return nil, 0, accessTokenErr("accesstoken.ListForAuthMethod", err)
	}
	var total int
	if err := db.QueryRow(ctx, `SELECT count(id) FROM identity_access_tokens WHERE "identityId" = @identityId AND "authMethod" = @method`, args).Scan(&total); err != nil {
		return nil, 0, accessTokenErr("accesstoken.ListForAuthMethod count", err)
	}
	tokens := make([]*models.AccessToken, len(found))
	for i := range found {
		tokens[i] = found[i].model()
	}
	return tokens, total, nil
}

func (s *accessTokenPostgres) CountLiveForAuthMethod(ctx context.Context, identityID string, method auth.IdentityAuthMethod) (int, error) {
	if !isUUID(identityID) {
		return 0, nil
	}
	var count int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT count(id) FROM identity_access_tokens t
		WHERE t."identityId" = @identityId AND t."authMethod" = @method AND t."isAccessTokenRevoked" = false
		AND NOT (t."accessTokenMaxTTL" > 0 AND t."createdAt" + make_interval(secs => LEAST(t."accessTokenMaxTTL", @maxTtl)) < NOW())`,
		pgx.NamedArgs{"identityId": identityID, "method": string(method), "maxTtl": models.MaxAccessTokenTTLSeconds}).Scan(&count)
	if err != nil {
		return 0, accessTokenErr("accesstoken.CountLiveForAuthMethod", err)
	}
	return count, nil
}

func (s *accessTokenPostgres) Update(ctx context.Context, token *models.AccessToken) (*models.AccessToken, error) {
	r := token.Record()
	if r.Version == "" {
		return nil, errutil.InternalServer("Access token was saved without being read from its store")
	}
	db := s.conn.Writer()
	rows, err := db.Query(ctx, `
		UPDATE identity_access_tokens t SET name = @name, "isAccessTokenRevoked" = @revoked
		WHERE t.id = @id AND t.xmin::text = @version RETURNING `+accessTokenColumns,
		pgx.NamedArgs{"id": r.ID, "name": r.Name, "revoked": r.Revoked, "version": r.Version})
	saved, err := oneAccessToken(rows, err, "accesstoken.Update")
	if err != nil || saved != nil {
		return saved, err
	}
	var exists bool
	if err := db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM identity_access_tokens WHERE id = @id)`, pgx.NamedArgs{"id": r.ID}).Scan(&exists); err != nil {
		return nil, accessTokenErr("accesstoken.Update exists", err)
	}
	if exists {
		return nil, models.StaleSaveError("The access token")
	}
	return nil, models.GoneSaveError("The access token")
}

func (s *accessTokenPostgres) Revoke(ctx context.Context, tokenID string) (*models.AccessToken, error) {
	if !isUUID(tokenID) {
		return nil, nil //nolint:nilnil // absent row
	}
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE identity_access_tokens t SET "isAccessTokenRevoked" = true WHERE t.id = @id RETURNING `+accessTokenColumns,
		pgx.NamedArgs{"id": tokenID})
	return oneAccessToken(rows, err, "accesstoken.Revoke")
}

func (s *accessTokenPostgres) DeleteForAuthMethod(ctx context.Context, identityID string, method auth.IdentityAuthMethod) (int, error) {
	if !isUUID(identityID) {
		return 0, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM identity_access_tokens WHERE "identityId" = @identityId AND "authMethod" = @method`,
		pgx.NamedArgs{"identityId": identityID, "method": string(method)})
	if err != nil {
		return 0, accessTokenErr("accesstoken.DeleteForAuthMethod", err)
	}
	return int(tag.RowsAffected()), nil
}

func setPruneSession(ctx context.Context, db pg.Querier) error {
	if _, err := db.Exec(ctx, `SELECT set_config('statement_timeout', @timeout, true), set_config('random_page_cost', '1.1', true)`,
		pgx.NamedArgs{"timeout": pruneStatementTimeoutText}); err != nil {
		return err
	}
	return nil
}

func (s *accessTokenPostgres) DeleteExpiredBatch(ctx context.Context, now time.Time, limit int) (int, error) {
	db := s.conn.Writer()
	if err := setPruneSession(ctx, db); err != nil {
		return 0, accessTokenErr("accesstoken.DeleteExpiredBatch settings", err)
	}
	tag, err := db.Exec(ctx, `
		DELETE FROM identity_access_tokens WHERE id IN (
			SELECT id FROM (
				SELECT id FROM identity_access_tokens WHERE "isAccessTokenRevoked" = true
				UNION ALL
				SELECT id FROM identity_access_tokens WHERE "accessTokenNumUsesLimit" > 0 AND "accessTokenNumUses" >= "accessTokenNumUsesLimit"
				UNION ALL
				SELECT id FROM identity_access_tokens WHERE "accessTokenTTL" > 0
					AND (COALESCE("accessTokenLastRenewedAt", "createdAt") AT TIME ZONE 'UTC')
						+ make_interval(secs => LEAST("accessTokenTTL", @maxTtl)) < @now::timestamptz AT TIME ZONE 'UTC'
			) AS all_expired_tokens LIMIT @limit)`,
		pgx.NamedArgs{"maxTtl": models.MaxAccessTokenTTLSeconds, "now": now, "limit": limit})
	if err != nil {
		return 0, accessTokenErr("accesstoken.DeleteExpiredBatch", err)
	}
	return int(tag.RowsAffected()), nil
}
