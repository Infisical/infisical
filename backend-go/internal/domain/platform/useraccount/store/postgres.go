package store

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const userColumns = `u.id::text, u.email, u."authMethods", u."superAdmin", u."firstName", u."lastName", u."isAccepted",
	u."isMfaEnabled", u.devices, u."createdAt", u."updatedAt", u."isGhost", u.username, u."isEmailVerified",
	u."consecutiveFailedMfaAttempts", u."isLocked", u."temporaryLockDateEnd", u."consecutiveFailedPasswordAttempts",
	u."selectedMfaMethod", u."hashedPassword", u."isGoogleVerified", u."isGitHubVerified", u."isGitLabVerified",
	u."lastSeenAnnouncementId"`

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(operation string, err error) error {
	return errutil.DatabaseErr("%s", operation).WithErrf("useraccount store %s: %w", operation, err)
}

func userFields(rec *models.Record) []any {
	return []any{
		&rec.ID, &rec.Email, &rec.AuthMethods, &rec.SuperAdmin, &rec.FirstName, &rec.LastName, &rec.IsAccepted,
		&rec.IsMfaEnabled, &rec.Devices, &rec.CreatedAt, &rec.UpdatedAt, &rec.IsGhost, &rec.Username, &rec.IsEmailVerified,
		&rec.ConsecutiveFailedMfaAttempts, &rec.IsLocked, &rec.TemporaryLockDateEnd, &rec.ConsecutiveFailedPasswordAttempts,
		&rec.SelectedMfaMethod, &rec.HashedPassword, &rec.IsGoogleVerified, &rec.IsGitHubVerified, &rec.IsGitLabVerified,
		&rec.LastSeenAnnouncementID,
	}
}

func oneUser(rows pgx.Rows, err error, operation string) (*models.User, error) {
	if err != nil {
		return nil, dbErr(operation, err)
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return nil, dbErr(operation, err)
		}
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	var rec models.Record
	if err := rows.Scan(userFields(&rec)...); err != nil {
		return nil, dbErr(operation, err)
	}
	return models.Restore(rec), nil
}

func (s *postgres) FindByID(ctx context.Context, userID string, from pgtx.ReadFrom) (*models.User, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+userColumns+` FROM users u WHERE u.id = @id LIMIT 1`,
		pgx.NamedArgs{"id": userID})
	return oneUser(rows, err, "Find user by id")
}

func (s *postgres) FindProfile(ctx context.Context, userID string) (*models.Profile, error) {
	const operation = "Find user profile"
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+userColumns+`, k."publicKey", k."encryptedPrivateKey", k.iv, k.tag, k.salt,
		       k."protectedKey", k."protectedKeyIV", k."protectedKeyTag"
		FROM users u LEFT JOIN user_encryption_keys k ON k."userId" = u.id
		WHERE u.id = @id LIMIT 1`, pgx.NamedArgs{"id": userID})
	if err != nil {
		return nil, dbErr(operation, err)
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return nil, dbErr(operation, err)
		}
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	var profile models.Profile
	keys := &profile.Keys
	fields := append(userFields(&profile.User), &keys.PublicKey, &keys.EncryptedPrivateKey, &keys.IV, &keys.Tag,
		&keys.Salt, &keys.ProtectedKey, &keys.ProtectedKeyIV, &keys.ProtectedKeyTag)
	if err := rows.Scan(fields...); err != nil {
		return nil, dbErr(operation, err)
	}
	profile.User.HashedPassword = nil
	return &profile, nil
}

func (s *postgres) SaveName(ctx context.Context, user *models.User) (*models.User, error) {
	rec := user.Record()
	rows, err := s.conn.Writer().Query(ctx,
		`UPDATE users u SET "firstName" = @firstName, "lastName" = @lastName WHERE u.id = @id RETURNING `+userColumns,
		pgx.NamedArgs{"id": rec.ID, "firstName": rec.FirstName, "lastName": rec.LastName})
	return oneUser(rows, err, "Save user name")
}

func (s *postgres) SaveAuthMethods(ctx context.Context, user *models.User) (*models.User, error) {
	rec := user.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE users u SET "authMethods" = @authMethods,
		       "hashedPassword" = CASE WHEN @clearPassword THEN NULL ELSE u."hashedPassword" END
		WHERE u.id = @id RETURNING `+userColumns,
		pgx.NamedArgs{"id": rec.ID, "authMethods": rec.AuthMethods, "clearPassword": user.PasswordCleared()})
	return oneUser(rows, err, "Save user auth methods")
}
