package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
)

// Store reads Secret Scanning data sources. Data sources without an app connection are not listed, as in TS.
type Store interface {
	ListByProjectID(ctx context.Context, projectID string) ([]models.DataSource, error)
	ListScans(ctx context.Context, dataSourceIDs []uuid.UUID) ([]models.Scan, error)
	CountResources(ctx context.Context, dataSourceIDs []uuid.UUID) (map[uuid.UUID]int, error)
	CountUnresolvedFindings(ctx context.Context, dataSourceIDs []uuid.UUID) (map[uuid.UUID]int, error)
}
