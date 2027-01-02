// Package store persists machine identities: identities, access token rows,
// revocation markers, and the Token Auth and Universal Auth configurations.
//
// Lookups return (nil, nil) for a missing row. Versioned saves compare the row's
// xmin with the version the model was read at and return models.StaleSaveError
// or models.GoneSaveError when the row moved on.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/iputil"
)

// AccessTokenWithIdentity is a token row with the identity fields a legacy JWT is completed from.
type AccessTokenWithIdentity struct {
	Token         *models.AccessToken
	IdentityOrgID string
	IdentityName  string
}

// AccessTokenStore is the identity_access_tokens table.
type AccessTokenStore interface {
	Insert(ctx context.Context, token *models.AccessToken) error
	FindByID(ctx context.Context, tokenID string) (*AccessTokenWithIdentity, error)
	FindForAuthMethod(ctx context.Context, tokenID string, method auth.IdentityAuthMethod, activeOnly bool) (*models.AccessToken, error)
	// ListForAuthMethod orders by updatedAt then id, newest first.
	ListForAuthMethod(ctx context.Context, identityID string, method auth.IdentityAuthMethod, offset, limit int) (tokens []*models.AccessToken, totalCount int, err error)
	// CountLiveForAuthMethod counts tokens that are not revoked and not past their max TTL.
	CountLiveForAuthMethod(ctx context.Context, identityID string, method auth.IdentityAuthMethod) (int, error)
	// Update saves the name and revoked flag over the version the token was read at.
	Update(ctx context.Context, token *models.AccessToken) (*models.AccessToken, error)
	Revoke(ctx context.Context, tokenID string) (*models.AccessToken, error)
	DeleteForAuthMethod(ctx context.Context, identityID string, method auth.IdentityAuthMethod) (int, error)
	// DeleteExpiredBatch deletes up to limit revoked, used up or expired rows. Run it in a transaction.
	DeleteExpiredBatch(ctx context.Context, now time.Time, limit int) (int, error)
}

// RevocationStore is the identity_access_token_revocations table.
type RevocationStore interface {
	// Insert upserts on the marker id.
	Insert(ctx context.Context, marker *models.RevocationMarker) error
	DeleteByScope(ctx context.Context, identityID, scope string) error
	// FindActiveForToken returns the unexpired per-token and identity-wide markers, then the scoped ones.
	FindActiveForToken(ctx context.Context, tokenID, identityID string, scopes []string) ([]*models.RevocationMarker, error)
	// DeleteExpiredBatch deletes up to limit expired markers. Run it in a transaction.
	DeleteExpiredBatch(ctx context.Context, limit int) (int, error)
}

// IdentityStore is the identities table.
// OwnedFilter selects identities an org owns: its own when ProjectID is nil, else the ones that project manages.
type OwnedFilter struct {
	OrgID     string
	ProjectID *string
	// Search keeps names containing the text, in any case.
	Search string
	// Limit of zero returns every match.
	Limit, Offset int
}

type IdentityStore interface {
	FindByID(ctx context.Context, identityID string) (*models.Identity, error)
	// FindByIDOnPrimary reads the row an edit is about to save over.
	FindByIDOnPrimary(ctx context.Context, identityID string) (*models.Identity, error)
	// FindByIDs returns the identities found, in no particular order.
	FindByIDs(ctx context.Context, identityIDs []string) ([]*models.Identity, error)
	// SearchByName pages through every identity on the instance whose name contains the term, ordered by name.
	SearchByName(ctx context.Context, term string, offset, limit int) (identities []*models.Identity, total int, err error)
	Insert(ctx context.Context, identity *models.Identity) error
	// Update saves the name, delete protection and disabled flag over the version the identity was read at.
	Update(ctx context.Context, identity *models.Identity) error
	DeleteByID(ctx context.Context, identityID string) (bool, error)
	// ListOwned pages through the identities an org owns and the number that match, before paging.
	ListOwned(ctx context.Context, filter OwnedFilter) (identities []*models.Identity, total int, err error)
	// ListAuthMethods returns the auth methods configured on the identity, in the order the API lists them.
	ListAuthMethods(ctx context.Context, identityID string) ([]auth.IdentityAuthMethod, error)
}

type TokenAuthStore interface {
	FindByIdentityID(ctx context.Context, identityID string) (*models.TokenAuth, error)
	FindByIdentityIDOnPrimary(ctx context.Context, identityID string) (*models.TokenAuth, error)
	Insert(ctx context.Context, tokenAuth *models.TokenAuth) (*models.TokenAuth, error)
	// Update saves the policy over the version the config was read at.
	Update(ctx context.Context, tokenAuth *models.TokenAuth) (*models.TokenAuth, error)
	DeleteByIdentityID(ctx context.Context, identityID string) (*models.TokenAuth, error)
	// FindTrustedIPs reports found=false when the identity has no Token Auth.
	FindTrustedIPs(ctx context.Context, identityID string) (ips []iputil.TrustedIP, found bool, err error)
}

type UniversalAuthStore interface {
	FindByIdentityID(ctx context.Context, identityID string) (*models.UniversalAuth, error)
	FindByIdentityIDOnPrimary(ctx context.Context, identityID string) (*models.UniversalAuth, error)
	FindByClientID(ctx context.Context, clientID string) (*models.UniversalAuth, error)
	Insert(ctx context.Context, universalAuth *models.UniversalAuth) (*models.UniversalAuth, error)
	// Update saves the settings over the version the config was read at.
	Update(ctx context.Context, universalAuth *models.UniversalAuth) (*models.UniversalAuth, error)
	DeleteByIdentityID(ctx context.Context, identityID string) (*models.UniversalAuth, error)
	// FindTrustedIPs reports found=false when the identity has no Universal Auth.
	FindTrustedIPs(ctx context.Context, identityID string) (ips []iputil.TrustedIP, found bool, err error)
}

type ClientSecretStore interface {
	Insert(ctx context.Context, secret *models.ClientSecret) (*models.ClientSecret, error)
	FindByID(ctx context.Context, id, universalAuthID string, primary bool) (*models.ClientSecret, error)
	// ListActive lists the secrets that are not revoked, narrowed to one prefix when given.
	ListActive(ctx context.Context, universalAuthID string, prefix *string, primary bool) ([]*models.ClientSecret, error)
	// CountLive counts secrets that are not revoked, used up or past their TTL.
	CountLive(ctx context.Context, universalAuthID string, primary bool) (int, error)
	// Update saves the revoked flag.
	Update(ctx context.Context, secret *models.ClientSecret) (*models.ClientSecret, error)
	RecordUse(ctx context.Context, clientSecretID string, now time.Time) error
	// DeleteExpiredBatch deletes up to limit revoked, used up or expired secrets.
	DeleteExpiredBatch(ctx context.Context, limit int) (int, error)
}
