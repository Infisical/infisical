package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/finding/models"
)

type Store interface {
	ListByProjectID(ctx context.Context, projectID string, filter models.ListFilter) ([]models.FindingDetails, int, error)
	CountByProjectID(ctx context.Context, projectID string, status string) (int, error)
	FindByIDWithDetails(ctx context.Context, id uuid.UUID) (*models.FindingDetails, error)
	// FindByIDOrLocationIDForUpdate locks the finding with the id, or the finding of the location with the id.
	FindByIDOrLocationIDForUpdate(ctx context.Context, id uuid.UUID) (*models.Finding, error)
	Update(ctx context.Context, id uuid.UUID, patch models.Patch) error
	ListLocations(ctx context.Context, findingID uuid.UUID, filter models.LocationFilter) ([]models.Location, int, error)
}
