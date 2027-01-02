package store

import (
	"context"
	"errors"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"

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

func (s *postgres) HasAlias(ctx context.Context, userID, aliasType string) (bool, error) {
	var found bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM user_aliases WHERE "userId" = @userId AND "aliasType" = @aliasType)`,
		pgx.NamedArgs{"userId": userID, "aliasType": aliasType}).Scan(&found)
	if err != nil {
		return false, dbErr("Find user alias", err)
	}
	return found, nil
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

func (s *postgres) SaveDevices(ctx context.Context, user *models.User) (*models.User, error) {
	rec := user.Record()
	rows, err := s.conn.Writer().Query(ctx,
		`UPDATE users u SET devices = @devices::jsonb WHERE u.id = @id RETURNING `+userColumns,
		pgx.NamedArgs{"id": rec.ID, "devices": string(rec.Devices)})
	return oneUser(rows, err, "Save user devices")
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

func (s *postgres) FindByUsername(ctx context.Context, username string) (*models.User, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+userColumns+` FROM users u WHERE u.username = @username LIMIT 1`,
		pgx.NamedArgs{"username": username})
	return oneUser(rows, err, "Find user by username")
}

func (s *postgres) Create(ctx context.Context, user *models.User) (*models.User, error) {
	rec := user.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO users AS u (email, username, "firstName", "lastName", "superAdmin", "isGhost", "isAccepted",
			"authMethods", "isEmailVerified", "hashedPassword")
		VALUES (@email, @username, @firstName, @lastName, @superAdmin, @isGhost, @isAccepted, @authMethods,
			@isEmailVerified, @hashedPassword)
		RETURNING `+userColumns, pgx.NamedArgs{
		"email": rec.Email, "username": rec.Username, "firstName": rec.FirstName, "lastName": rec.LastName,
		"superAdmin": rec.SuperAdmin, "isGhost": rec.IsGhost, "isAccepted": rec.IsAccepted, "authMethods": rec.AuthMethods,
		"isEmailVerified": rec.IsEmailVerified, "hashedPassword": rec.HashedPassword,
	})
	return oneUser(rows, err, "Create user")
}

func (s *postgres) CreatePasswordKeys(ctx context.Context, user *models.User) error {
	rec := user.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO user_encryption_keys ("userId", "encryptionVersion", "hashedPassword") VALUES (@userId, 2, @hashedPassword)`,
		pgx.NamedArgs{"userId": rec.ID, "hashedPassword": rec.HashedPassword})
	if err != nil {
		return dbErr("Create user encryption keys", err)
	}
	return nil
}

func (s *postgres) ListByEmail(ctx context.Context, email string, from pgtx.ReadFrom) ([]*models.User, error) {
	const operation = "List users by email"
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+userColumns+` FROM users u WHERE u.email = @email ORDER BY u."createdAt"`,
		pgx.NamedArgs{"email": email})
	if err != nil {
		return nil, dbErr(operation, err)
	}
	defer rows.Close()
	var users []*models.User
	for rows.Next() {
		var rec models.Record
		if err := rows.Scan(userFields(&rec)...); err != nil {
			return nil, dbErr(operation, err)
		}
		users = append(users, models.Restore(rec))
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(operation, err)
	}
	return users, nil
}

func (s *postgres) ListPasswordHandshakeKeys(ctx context.Context, username string) ([]models.PasswordHandshakeKeys, error) {
	const operation = "Find user enc by email"
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT k."userId"::text, u.username, COALESCE(u."isAccepted", false), u."authMethods", k.salt, k.verifier
		FROM users u JOIN user_encryption_keys k ON k."userId" = u.id
		WHERE lower(u.username) = lower(@username) AND u."isGhost" = false`, pgx.NamedArgs{"username": username})
	if err != nil {
		return nil, dbErr(operation, err)
	}
	keys, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.PasswordHandshakeKeys, error) {
		var k models.PasswordHandshakeKeys
		err := row.Scan(&k.UserID, &k.Username, &k.IsAccepted, &k.AuthMethods, &k.Salt, &k.Verifier)
		return k, err
	})
	if err != nil {
		return nil, dbErr(operation, err)
	}
	return keys, nil
}

func (s *postgres) SaveSrpHandshake(ctx context.Context, userID, clientPublicKey, serverPrivateKey string) (*string, bool, error) {
	var salt *string
	err := s.conn.Writer().QueryRow(ctx, `
		UPDATE user_encryption_keys SET "clientPublicKey" = @clientPublicKey, "serverPrivateKey" = @serverPrivateKey
		WHERE "userId" = @userId RETURNING salt`,
		pgx.NamedArgs{"userId": userID, "clientPublicKey": clientPublicKey, "serverPrivateKey": serverPrivateKey}).Scan(&salt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, dbErr("Update user enc by user id", err)
	}
	return salt, true, nil
}

func (s *postgres) IncrementFailedPasswordAttempts(ctx context.Context, userID string) error {
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE users SET "consecutiveFailedPasswordAttempts" = "consecutiveFailedPasswordAttempts" + 1 WHERE id = @id`,
		pgx.NamedArgs{"id": userID})
	if err != nil {
		return dbErr("Increment failed password attempts", err)
	}
	return nil
}

func (s *postgres) ResetFailedPasswordAttempts(ctx context.Context, userID string) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE users SET "consecutiveFailedPasswordAttempts" = 0 WHERE id = @id`,
		pgx.NamedArgs{"id": userID})
	if err != nil {
		return dbErr("Reset failed password attempts", err)
	}
	return nil
}

func (s *postgres) IncrementFailedMfaAttempts(ctx context.Context, userID string) (*models.User, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE users u SET "consecutiveFailedMfaAttempts" = COALESCE(u."consecutiveFailedMfaAttempts", 0) + 1
		WHERE u.id = @id RETURNING `+userColumns, pgx.NamedArgs{"id": userID})
	return oneUser(rows, err, "Increment failed MFA attempts")
}

func (s *postgres) SaveMfaLock(ctx context.Context, user *models.User) (*models.User, error) {
	rec := user.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE users u SET "isLocked" = @isLocked, "temporaryLockDateEnd" = @temporaryLockDateEnd
		WHERE u.id = @id RETURNING `+userColumns,
		pgx.NamedArgs{"id": rec.ID, "isLocked": rec.IsLocked, "temporaryLockDateEnd": rec.TemporaryLockDateEnd})
	return oneUser(rows, err, "Save user MFA lock")
}

func (s *postgres) ResetMfaFailures(ctx context.Context, userID string) error {
	_, err := s.conn.Writer().Exec(ctx,
		`UPDATE users SET "consecutiveFailedMfaAttempts" = 0, "temporaryLockDateEnd" = NULL WHERE id = @id`,
		pgx.NamedArgs{"id": userID})
	if err != nil {
		return dbErr("Reset MFA failures", err)
	}
	return nil
}

func (s *postgres) Unlock(ctx context.Context, userID string) error {
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE users SET "consecutiveFailedMfaAttempts" = 0, "isLocked" = false, "temporaryLockDateEnd" = NULL
		WHERE id = @id`, pgx.NamedArgs{"id": userID})
	if err != nil {
		return dbErr("Unlock user", err)
	}
	return nil
}

func (s *postgres) SaveMfaSettings(ctx context.Context, user *models.User) (*models.User, error) {
	rec := user.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE users u SET "isMfaEnabled" = @isMfaEnabled, "selectedMfaMethod" = @selectedMfaMethod
		WHERE u.id = @id RETURNING `+userColumns,
		pgx.NamedArgs{"id": rec.ID, "isMfaEnabled": rec.IsMfaEnabled, "selectedMfaMethod": rec.SelectedMfaMethod})
	return oneUser(rows, err, "Save user MFA settings")
}

const serverAdminUserFilter = `
	FROM users u
	WHERE u."isGhost" = false
	  AND (@term = '' OR u.email ILIKE @like OR u."firstName" ILIKE @like OR u."lastName" ILIKE @like
	       OR lower(u.username) LIKE @like)
	  AND (NOT @adminsOnly OR u."superAdmin" = true)`

func (s *postgres) ListForServerAdmin(ctx context.Context, filter ServerAdminUserFilter) ([]*models.User, int, error) {
	const operation = "List users for server admin"
	args := pgx.NamedArgs{
		"term": filter.SearchTerm, "like": "%" + sqlfilter.EscapeLike(filter.SearchTerm) + "%", "adminsOnly": filter.AdminsOnly,
		"limit": filter.Limit, "offset": filter.Offset,
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+userColumns+serverAdminUserFilter+` ORDER BY u.username LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, 0, dbErr(operation, err)
	}
	defer rows.Close()
	var users []*models.User
	for rows.Next() {
		var rec models.Record
		if err := rows.Scan(userFields(&rec)...); err != nil {
			return nil, 0, dbErr(operation, err)
		}
		users = append(users, models.Restore(rec))
	}
	if err := rows.Err(); err != nil {
		return nil, 0, dbErr(operation, err)
	}
	var total int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(*)`+serverAdminUserFilter, args).Scan(&total); err != nil {
		return nil, 0, dbErr(operation, err)
	}
	return users, total, nil
}

func (s *postgres) CountServerAdmins(ctx context.Context, from pgtx.ReadFrom) (int, error) {
	var count int
	if err := s.conn.Reader(from).QueryRow(ctx, `SELECT count(*) FROM users WHERE "superAdmin" = true`).Scan(&count); err != nil {
		return 0, dbErr("Count server admins", err)
	}
	return count, nil
}

func (s *postgres) ListServerAdminIDs(ctx context.Context, from pgtx.ReadFrom) ([]string, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT id::text FROM users WHERE "superAdmin" = true`)
	if err != nil {
		return nil, dbErr("List server admin ids", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, dbErr("List server admin ids", err)
	}
	return ids, nil
}

func (s *postgres) SaveServerAdmin(ctx context.Context, user *models.User) (*models.User, error) {
	rec := user.Record()
	rows, err := s.conn.Writer().Query(ctx,
		`UPDATE users u SET "superAdmin" = @superAdmin WHERE u.id = @id RETURNING `+userColumns,
		pgx.NamedArgs{"id": rec.ID, "superAdmin": rec.SuperAdmin})
	return oneUser(rows, err, "Save user server admin access")
}
