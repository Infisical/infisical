package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/models"
)

// Owner selects the shares one user or identity created in an organization.
type Owner struct {
	OrgID      uuid.UUID
	UserID     *uuid.UUID
	IdentityID *uuid.UUID
	Type       models.Type
}

type Store interface {
	Create(ctx context.Context, rec models.Record) (*models.SharedSecret, error)
	// FindShare looks a share up by its hex identifier; typed limits the match to TypeShare rows.
	FindShare(ctx context.Context, identifier string, typed bool) (*models.SharedSecret, error)
	ListByOwner(ctx context.Context, owner Owner, offset, limit int) ([]*models.SharedSecret, error)
	CountByOwner(ctx context.Context, owner Owner) (int, error)
	// Scrub clears the stored value of a spent share and keeps the row.
	Scrub(ctx context.Context, id uuid.UUID) error
	// RecordView stamps lastViewedAt and uses up one view when the share has a view limit.
	RecordView(ctx context.Context, id uuid.UUID) error
	Delete(ctx context.Context, id uuid.UUID) (*models.SharedSecret, error)
	// LockAccess serialises concurrent reads of one share so a view limit cannot be overrun.
	LockAccess(ctx context.Context, publicID string) error
}

type AssetStore interface {
	FindAsset(ctx context.Context, orgID uuid.UUID, assetType models.AssetType) (*models.Asset, error)
	ListAssetTypes(ctx context.Context, orgID uuid.UUID) ([]models.AssetType, error)
	UpsertAsset(ctx context.Context, orgID uuid.UUID, assetType models.AssetType, asset models.Asset) error
	DeleteAssets(ctx context.Context, orgID uuid.UUID, assetType models.AssetType) error
}
