// Package store persists user accounts (users, user_encryption_keys). Each save writes only the
// columns its change touches, because other code still writes the rest of the row.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Store lookups and saves return nil when the user does not exist.
// ServerAdminUserFilter is a page of the server admin console's user list.
type ServerAdminUserFilter struct {
	Limit      int
	Offset     int
	SearchTerm string
	AdminsOnly bool
}

type Store interface {
	ListForServerAdmin(ctx context.Context, filter ServerAdminUserFilter) ([]*models.User, int, error)
	CountServerAdmins(ctx context.Context, from pgtx.ReadFrom) (int, error)
	ListServerAdminIDs(ctx context.Context, from pgtx.ReadFrom) ([]string, error)
	SaveServerAdmin(ctx context.Context, user *models.User) (*models.User, error)
	FindByID(ctx context.Context, userID string, from pgtx.ReadFrom) (*models.User, error)
	FindProfile(ctx context.Context, userID string) (*models.Profile, error)
	FindByUsername(ctx context.Context, username string) (*models.User, error)
	// HasAlias reports whether the user signed in through an identity provider of aliasType (saml, oidc, ldap).
	HasAlias(ctx context.Context, userID, aliasType string) (bool, error)
	// Create inserts a new account and returns it as stored.
	Create(ctx context.Context, user *models.User) (*models.User, error)
	// CreatePasswordKeys stores the user's password hash as version 2 key material (user_encryption_keys).
	CreatePasswordKeys(ctx context.Context, user *models.User) error
	// ListByEmail matches the email exactly, ghosts included, as the account list for a shared address does.
	ListByEmail(ctx context.Context, email string, from pgtx.ReadFrom) ([]*models.User, error)
	// ListPasswordHandshakeKeys matches the username whatever its case; ghost users are left out.
	ListPasswordHandshakeKeys(ctx context.Context, username string) ([]models.PasswordHandshakeKeys, error)
	// SaveSrpHandshake reports found=false when the user has no key material.
	SaveSrpHandshake(ctx context.Context, userID, clientPublicKey, serverPrivateKey string) (salt *string, found bool, err error)
	IncrementFailedPasswordAttempts(ctx context.Context, userID string) error
	ResetFailedPasswordAttempts(ctx context.Context, userID string) error
	SaveName(ctx context.Context, user *models.User) (*models.User, error)
	SaveAuthMethods(ctx context.Context, user *models.User) (*models.User, error)
	SaveDevices(ctx context.Context, user *models.User) (*models.User, error)
	// IncrementFailedMfaAttempts counts a failed MFA attempt and returns the user as it is after.
	IncrementFailedMfaAttempts(ctx context.Context, userID string) (*models.User, error)
	SaveMfaLock(ctx context.Context, user *models.User) (*models.User, error)
	// ResetMfaFailures clears the count and a temporary lock after a successful verification.
	ResetMfaFailures(ctx context.Context, userID string) error
	// Unlock lifts both the permanent and the temporary MFA lock.
	Unlock(ctx context.Context, userID string) error
	// SaveMfaSettings writes whether MFA is on and the selected method.
	SaveMfaSettings(ctx context.Context, user *models.User) (*models.User, error)
}
