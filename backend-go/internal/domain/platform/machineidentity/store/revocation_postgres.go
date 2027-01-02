package store

import (
	"context"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var pruneStatementTimeoutText = strconv.Itoa(pruneStatementTimeoutMs)

type revocationPostgres struct{ conn pgtx.Conn }

func NewRevocationPostgres(conn pgtx.Conn) RevocationStore { return &revocationPostgres{conn: conn} }

const revocationColumns = `id, "identityId", "expiresAt", "revokedAt", scope, "createdAt", "updatedAt"`

type revocationRow struct {
	ID         string     `db:"id"`
	IdentityID string     `db:"identityId"`
	ExpiresAt  time.Time  `db:"expiresAt"`
	RevokedAt  *time.Time `db:"revokedAt"`
	Scope      *string    `db:"scope"`
	CreatedAt  time.Time  `db:"createdAt"`
	UpdatedAt  time.Time  `db:"updatedAt"`
}

func revocationErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query identity access token revocations").WithErrf("%s: %w", op, err)
}

func (s *revocationPostgres) Insert(ctx context.Context, marker *models.RevocationMarker) error {
	r := marker.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO identity_access_token_revocations (id, "identityId", "expiresAt", "revokedAt", scope)
		VALUES (@id, @identityId, @expiresAt, @revokedAt, @scope)
		ON CONFLICT (id) DO UPDATE SET "identityId" = EXCLUDED."identityId", "expiresAt" = EXCLUDED."expiresAt",
			"revokedAt" = EXCLUDED."revokedAt", scope = EXCLUDED.scope, "updatedAt" = NOW()`,
		pgx.NamedArgs{"id": r.ID, "identityId": r.IdentityID, "expiresAt": r.ExpiresAt, "revokedAt": r.RevokedAt, "scope": r.Scope})
	if err != nil {
		return revocationErr("revocation.Insert", err)
	}
	return nil
}

func (s *revocationPostgres) DeleteByScope(ctx context.Context, identityID, scope string) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM identity_access_token_revocations WHERE "identityId" = @identityId AND scope = @scope`,
		pgx.NamedArgs{"identityId": identityID, "scope": scope})
	if err != nil {
		return revocationErr("revocation.DeleteByScope", err)
	}
	return nil
}

func (s *revocationPostgres) FindActiveForToken(ctx context.Context, tokenID, identityID string, scopes []string) ([]*models.RevocationMarker, error) {
	// Primary: a marker written a moment ago must refuse the token before a replica has it.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT `+revocationColumns+` FROM identity_access_token_revocations
		WHERE "identityId" = @identityId AND "expiresAt" > NOW() AND id::text = ANY(@ids)
		UNION ALL
		SELECT `+revocationColumns+` FROM identity_access_token_revocations
		WHERE "identityId" = @identityId AND "expiresAt" > NOW() AND scope = ANY(@scopes)`,
		pgx.NamedArgs{"identityId": identityID, "ids": []string{tokenID, identityID}, "scopes": scopes})
	if err != nil {
		return nil, revocationErr("revocation.FindActiveForToken", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[revocationRow])
	if err != nil {
		return nil, revocationErr("revocation.FindActiveForToken", err)
	}
	markers := make([]*models.RevocationMarker, len(found))
	for i, r := range found {
		markers[i] = models.RestoreRevocationMarker(models.RevocationMarkerRecord{
			ID: r.ID, IdentityID: r.IdentityID, ExpiresAt: r.ExpiresAt, RevokedAt: r.RevokedAt, Scope: r.Scope,
			CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		})
	}
	return markers, nil
}

func (s *revocationPostgres) DeleteExpiredBatch(ctx context.Context, limit int) (int, error) {
	db := s.conn.Writer()
	if err := setPruneSession(ctx, db); err != nil {
		return 0, revocationErr("revocation.DeleteExpiredBatch settings", err)
	}
	tag, err := db.Exec(ctx, `
		DELETE FROM identity_access_token_revocations WHERE id IN (
			SELECT id FROM identity_access_token_revocations WHERE "expiresAt" < NOW() LIMIT @limit)`, pgx.NamedArgs{"limit": limit})
	if err != nil {
		return 0, revocationErr("revocation.DeleteExpiredBatch", err)
	}
	return int(tag.RowsAffected()), nil
}
