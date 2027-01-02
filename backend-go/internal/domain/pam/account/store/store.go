// Package store persists PAM accounts in pam_accounts.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
)

// Store is PAM account persistence. Lookups return (nil, nil) for a missing account.
type Store interface {
	Create(ctx context.Context, a *models.Account) (*models.Account, error)
	// FindDetail is the account joined with its template and folder.
	FindDetail(ctx context.Context, id uuid.UUID) (*models.Detail, error)
	// HasLiveAccess reports whether the account has a live session or an open access request or grant.
	HasLiveAccess(ctx context.Context, id uuid.UUID) (bool, error)
	// Delete removes the account with its resource memberships and its own rotation-account link. It returns
	// ErrStillReferenced when another row still references the account.
	Delete(ctx context.Context, id uuid.UUID) error
	ListRotationDependents(ctx context.Context, id uuid.UUID) ([]*models.Account, error)
	ListDiscoverySourceNames(ctx context.Context, id uuid.UUID) ([]string, error)
	// SetInternalMetadata replaces the account's encrypted internal metadata (an SSH account's CA key pair).
	SetInternalMetadata(ctx context.Context, id uuid.UUID, blob []byte) error
	ListByDiscoveryFingerprint(ctx context.Context, projectID, fingerprint string) ([]*models.Account, error)
	ListDiscoveryCredentials(ctx context.Context, projectID string) ([]DiscoveryCredential, error)
}

// ErrStillReferenced is a delete refused by a foreign key.
var ErrStillReferenced = errors.New("pam account is still referenced")

// DiscoveryCredential is a discovery source in the project and the configuration naming the accounts it signs in
// with.
type DiscoveryCredential struct {
	SourceName          string
	CredentialAccountID uuid.UUID
	Configuration       json.RawMessage
}

// AccountIDs lists the accounts the source signs in with: its main credential, then any extra ones it configures.
func (c DiscoveryCredential) AccountIDs() []uuid.UUID {
	ids := []uuid.UUID{c.CredentialAccountID}
	var config struct {
		CredentialAccountIDs []string `json:"credentialAccountIds"`
	}
	_ = json.Unmarshal(c.Configuration, &config)
	for _, raw := range config.CredentialAccountIDs {
		id, err := uuid.Parse(raw)
		if err == nil && !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	return ids
}
