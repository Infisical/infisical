package mail

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgresRefreshTokens struct {
	conn pgtx.Conn
}

// NewPostgresRefreshTokens reads from the primary on purpose: a lagging replica could return a
// refresh token that was already rotated.
func NewPostgresRefreshTokens(conn pgtx.Conn) RefreshTokenRecords {
	return &postgresRefreshTokens{conn: conn}
}

func (s *postgresRefreshTokens) Find(ctx context.Context, seedFingerprint string) ([]byte, error) {
	var encrypted []byte
	err := s.conn.Writer().QueryRow(ctx,
		`SELECT "encryptedRefreshToken" FROM smtp_oauth_refresh_tokens WHERE "seedFingerprint" = @fingerprint LIMIT 1`,
		pgx.NamedArgs{"fingerprint": seedFingerprint}).Scan(&encrypted)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find SMTP OAuth refresh token").WithErr(err)
	}
	return encrypted, nil
}

func (s *postgresRefreshTokens) Save(ctx context.Context, seedFingerprint string, encryptedRefreshToken []byte) error {
	_, err := s.conn.Writer().Exec(ctx,
		`INSERT INTO smtp_oauth_refresh_tokens ("seedFingerprint", "encryptedRefreshToken")
		 VALUES (@fingerprint, @encrypted)
		 ON CONFLICT ("seedFingerprint") DO UPDATE SET "encryptedRefreshToken" = EXCLUDED."encryptedRefreshToken"`,
		pgx.NamedArgs{"fingerprint": seedFingerprint, "encrypted": encryptedRefreshToken})
	if err != nil {
		return errutil.DatabaseErr("Save SMTP OAuth refresh token").WithErr(err)
	}
	return nil
}

func (s *postgresRefreshTokens) DeleteOthersUpdatedBefore(ctx context.Context, seedFingerprint string, updatedBefore time.Time) error {
	_, err := s.conn.Writer().Exec(ctx,
		`DELETE FROM smtp_oauth_refresh_tokens WHERE "seedFingerprint" <> @fingerprint AND "updatedAt" < @before`,
		pgx.NamedArgs{"fingerprint": seedFingerprint, "before": updatedBefore})
	if err != nil {
		return errutil.DatabaseErr("Delete replaced SMTP OAuth refresh tokens").WithErr(err)
	}
	return nil
}
