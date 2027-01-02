// Package store reads and writes KMS Core state: KMS keys (kms_keys with
// their internal_kms or external_kms row), archived key versions, and the key
// columns of organizations and projects.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
)

// KeyFilter narrows Find. Nil fields are not filtered on.
type KeyFilter struct {
	ID    *uuid.UUID
	IDs   []uuid.UUID
	OrgID *uuid.UUID
	// ProjectID filters on the project; NoProject selects keys that belong to no project.
	ProjectID  *string
	NoProject  bool
	Name       *string
	IsReserved *bool
	KeyUsage   *models.KeyUsage
	IsExternal *bool
}

// KeyPageQuery lists the customer-managed keys of a project.
type KeyPageQuery struct {
	ProjectID string
	Offset    int
	// Limit 0 returns every key.
	Limit   int
	OrderBy string
	// Descending orders newest (or last by name) first.
	Descending bool
	Search     string
}

// KeyStore persists KMS keys together with their key material or provider configuration.
// Lookups return (nil, nil) when the key does not exist.
type KeyStore interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.KmsKey, error)
	// Find returns matching keys, oldest first.
	Find(ctx context.Context, filter KeyFilter) ([]*models.KmsKey, error)
	// FindForUpdate locks the key's rows until the transaction ends.
	FindForUpdate(ctx context.Context, id uuid.UUID) (*models.KmsKey, error)
	// FindPublishedByID returns a key whose public key is published and whose project is not pending deletion.
	FindPublishedByID(ctx context.Context, id uuid.UUID) (*models.KmsKey, error)
	ListProjectKeys(ctx context.Context, query KeyPageQuery) (keys []*models.KmsKey, totalCount int, err error)
	CountProjectKeysInOrg(ctx context.Context, orgID uuid.UUID, projectType string) (int, error)
	// CountExternalInOrgTree counts external keys over the root org and its sub-orgs, where plans resolve.
	CountExternalInOrgTree(ctx context.Context, orgID uuid.UUID) (int, error)
	Insert(ctx context.Context, key *models.KmsKey) error
	Save(ctx context.Context, key *models.KmsKey) error
	Delete(ctx context.Context, id uuid.UUID) error
	DeleteMany(ctx context.Context, ids []uuid.UUID) (int, error)
}

// KeyVersionStore persists the key material a rotation replaced.
type KeyVersionStore interface {
	Insert(ctx context.Context, version *models.KeyVersion) error
	ListByInternalKmsID(ctx context.Context, internalKmsID uuid.UUID) ([]*models.KeyVersion, error)
}

// OrganizationKeyStore writes only the key columns of organizations.
// Claims set a column that is still empty and report whether this call won.
type OrganizationKeyStore interface {
	Find(ctx context.Context, orgID uuid.UUID) (*models.OrganizationKey, error)
	ClaimKmsKey(ctx context.Context, key *models.OrganizationKey) (bool, error)
	ClaimDataKey(ctx context.Context, key *models.OrganizationKey) (bool, error)
	ReferencesKey(ctx context.Context, kmsKeyID uuid.UUID) (bool, error)
	IsOrganization(ctx context.Context, id string) (bool, error)
}

// ProjectKeyStore writes only the key columns of projects.
type ProjectKeyStore interface {
	// Find skips projects pending deletion.
	Find(ctx context.Context, projectID string) (*models.ProjectKey, error)
	ClaimKmsKey(ctx context.Context, key *models.ProjectKey) (bool, error)
	ClaimDataKey(ctx context.Context, key *models.ProjectKey) (bool, error)
	ClaimCertificateKey(ctx context.Context, key *models.ProjectKey) (bool, error)
	// SwitchKey replaces the key and data key only if the project still uses expectedKmsKeyID.
	SwitchKey(ctx context.Context, key *models.ProjectKey, expectedKmsKeyID uuid.UUID) (bool, error)
	Save(ctx context.Context, key *models.ProjectKey) error
	ReferencesKey(ctx context.Context, kmsKeyID uuid.UUID) (bool, error)
	FindWrappedDataKeys(ctx context.Context, kmsKeyID uuid.UUID) ([][]byte, error)
	// FindOrgIDIncludingPendingDeletion returns "" when no project has the ID.
	FindOrgIDIncludingPendingDeletion(ctx context.Context, projectID string) (string, error)
}

// Locks are transaction-scoped advisory locks. The IDs are frozen: TS pods
// take the same ones during a rolling deploy. Take them in the order root
// key, org, project; key before data key.
type Locks interface {
	RootKey(ctx context.Context) error
	OrgKey(ctx context.Context, orgID uuid.UUID) error
	OrgDataKey(ctx context.Context, orgID uuid.UUID) error
	ProjectKey(ctx context.Context, projectID string) error
	ProjectDataKey(ctx context.Context, projectID string) error
}
