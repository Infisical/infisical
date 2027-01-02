package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(operation string, err error) error {
	return errutil.DatabaseErr("%s", operation).WithErrf("mfa store %s: %w", operation, err)
}

func (s *postgres) FindTotp(ctx context.Context, userID string) (*models.TotpFactor, error) {
	var rec models.TotpRecord
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT id::text, "userId"::text, "encryptedSecret", "isVerified" FROM totp_configs WHERE "userId" = @userId LIMIT 1`,
		pgx.NamedArgs{"userId": userID}).Scan(&rec.ID, &rec.UserID, &rec.EncryptedSecret, &rec.IsVerified)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("Find TOTP configuration", err)
	}
	return models.RestoreTotp(rec), nil
}

func (s *postgres) HasVerifiedTotp(ctx context.Context, userID string) (bool, error) {
	var exists bool
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM totp_configs WHERE "userId" = @userId AND "isVerified" = true)`,
		pgx.NamedArgs{"userId": userID}).Scan(&exists)
	if err != nil {
		return false, dbErr("Find verified TOTP configuration", err)
	}
	return exists, nil
}

func (s *postgres) InsertTotp(ctx context.Context, userID string, encryptedSecret []byte) (*models.TotpFactor, error) {
	rec := models.TotpRecord{UserID: userID, EncryptedSecret: encryptedSecret}
	err := s.conn.Writer().QueryRow(ctx, `
		INSERT INTO totp_configs ("userId", "encryptedSecret") VALUES (@userId, @secret) RETURNING id::text`,
		pgx.NamedArgs{"userId": userID, "secret": encryptedSecret}).Scan(&rec.ID)
	if err != nil {
		return nil, dbErr("Create TOTP configuration", err)
	}
	return models.RestoreTotp(rec), nil
}

func (s *postgres) SaveTotpVerified(ctx context.Context, factor *models.TotpFactor) error {
	rec := factor.Record()
	_, err := s.conn.Writer().Exec(ctx, `UPDATE totp_configs SET "isVerified" = @verified, "updatedAt" = now() WHERE id = @id`,
		pgx.NamedArgs{"id": rec.ID, "verified": rec.IsVerified})
	if err != nil {
		return dbErr("Verify TOTP configuration", err)
	}
	return nil
}

func (s *postgres) DeleteTotp(ctx context.Context, userID string) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM totp_configs WHERE "userId" = @userId`,
		pgx.NamedArgs{"userId": userID}); err != nil {
		return dbErr("Delete TOTP configuration", err)
	}
	return nil
}

func (s *postgres) CountWebAuthnCredentials(ctx context.Context, userID string) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(*) FROM webauthn_credentials WHERE "userId" = @userId`,
		pgx.NamedArgs{"userId": userID}).Scan(&count)
	if err != nil {
		return 0, dbErr("Count WebAuthn credentials", err)
	}
	return count, nil
}

func (s *postgres) findRecoveryCodes(ctx context.Context, userID, lock string) (*models.RecoveryCodeSet, error) {
	var rec models.RecoveryCodeRecord
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT id::text, "userId"::text, "encryptedRecoveryCodes" FROM user_mfa_recovery_codes
		WHERE "userId" = @userId LIMIT 1`+lock,
		pgx.NamedArgs{"userId": userID}).Scan(&rec.ID, &rec.UserID, &rec.EncryptedRecoveryCodes)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("Find recovery codes", err)
	}
	return models.RestoreRecoveryCodes(rec), nil
}

func (s *postgres) FindRecoveryCodes(ctx context.Context, userID string) (*models.RecoveryCodeSet, error) {
	return s.findRecoveryCodes(ctx, userID, "")
}

func (s *postgres) FindRecoveryCodesForUpdate(ctx context.Context, userID string) (*models.RecoveryCodeSet, error) {
	return s.findRecoveryCodes(ctx, userID, " FOR UPDATE")
}

func (s *postgres) ReplaceRecoveryCodes(ctx context.Context, set *models.RecoveryCodeSet) error {
	rec := set.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO user_mfa_recovery_codes ("userId", "encryptedRecoveryCodes") VALUES (@userId, @codes)
		ON CONFLICT ("userId") DO UPDATE SET "encryptedRecoveryCodes" = EXCLUDED."encryptedRecoveryCodes", "updatedAt" = now()`,
		pgx.NamedArgs{"userId": rec.UserID, "codes": rec.EncryptedRecoveryCodes})
	if err != nil {
		return dbErr("Replace recovery codes", err)
	}
	return nil
}

func (s *postgres) SaveRecoveryCodes(ctx context.Context, set *models.RecoveryCodeSet) error {
	rec := set.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE user_mfa_recovery_codes SET "encryptedRecoveryCodes" = @codes, "updatedAt" = now() WHERE id = @id`,
		pgx.NamedArgs{"id": rec.ID, "codes": rec.EncryptedRecoveryCodes})
	if err != nil {
		return dbErr("Save recovery codes", err)
	}
	return nil
}

func (s *postgres) DeleteRecoveryCodes(ctx context.Context, userID string) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM user_mfa_recovery_codes WHERE "userId" = @userId`,
		pgx.NamedArgs{"userId": userID}); err != nil {
		return dbErr("Delete recovery codes", err)
	}
	return nil
}
