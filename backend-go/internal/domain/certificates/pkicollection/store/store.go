// Package store persists PKI collections and their items.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkicollection/models"
)

type ItemFilter struct {
	Type   *models.ItemType
	Offset int
	Limit  int
}

type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Collection, error)
	Create(ctx context.Context, c *models.Collection) (*models.Collection, error)
	Update(ctx context.Context, c *models.Collection) (*models.Collection, error)
	Delete(ctx context.Context, id uuid.UUID) error

	FindItem(ctx context.Context, collectionID, itemID uuid.UUID) (*models.Item, error)
	// FindItemFor returns the collection's item pointing at the given CA or certificate.
	FindItemFor(ctx context.Context, collectionID uuid.UUID, itemType models.ItemType, targetID uuid.UUID) (*models.Item, error)
	CreateItem(ctx context.Context, it *models.Item) (*models.Item, error)
	DeleteItem(ctx context.Context, id uuid.UUID) error
	// ListItems orders newest first; an Offset or Limit of zero is not applied.
	ListItems(ctx context.Context, collectionID uuid.UUID, f ItemFilter) ([]models.ListedItem, error)
	CountItems(ctx context.Context, collectionID uuid.UUID) (int, error)
}
