package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
)

// Directory reads machine identities across every organization, for the instance admin console.
type Directory struct{ identities store.IdentityStore }

func NewDirectory(identities store.IdentityStore) *Directory {
	return &Directory{identities: identities}
}

func (d *Directory) Search(ctx context.Context, term string, offset, limit int) ([]*models.Identity, int, error) {
	return d.identities.SearchByName(ctx, term, offset, limit)
}

// Find returns nil when no identity has the id.
func (d *Directory) Find(ctx context.Context, identityID string) (*models.Identity, error) {
	return d.identities.FindByID(ctx, identityID)
}
