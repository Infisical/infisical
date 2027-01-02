// Package service holds the machine identity use cases: access tokens, the
// login pipeline every auth method issues through, and the auth methods this
// capability owns.
package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Stores are the machine identity stores bound to one connection or transaction.
type Stores struct {
	Identities     store.IdentityStore
	AccessTokens   store.AccessTokenStore
	Revocations    store.RevocationStore
	TokenAuths     store.TokenAuthStore
	UniversalAuths store.UniversalAuthStore
	ClientSecrets  store.ClientSecretStore
}

// Tx runs machine identity writes in one transaction.
type Tx = pgtx.Runner[Stores]

// OrgMembership is the part of an identity's effective org membership this domain reads.
type OrgMembership struct {
	IsActive bool
}

// Memberships is Access Control's view of an identity's org memberships.
type Memberships interface {
	// FindEffectiveOrgMembership returns nil when the identity has no membership in the org.
	FindEffectiveOrgMembership(ctx context.Context, identityID, orgID string) (*OrgMembership, error)
}

// OrgRoleHolders tells whether an identity's own membership in an org holds a role.
type OrgRoleHolders interface {
	HoldsOrgRole(ctx context.Context, identityID, orgID string) (bool, error)
}

// Org is an organization as tokens are scoped to it. RootOrgID and ParentOrgID
// are empty for a root organization.
type Org struct {
	ID          string
	Name        string
	Slug        string
	RootOrgID   string
	ParentOrgID string
}

// Organizations reads organizations, including ones pending deletion.
type Organizations interface {
	FindAnyOrganization(ctx context.Context, orgID string) (*Org, error)
	FindSubOrganizationInRootBySlug(ctx context.Context, rootOrgID, slug string) (*Org, error)
}
