package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
)

// Store reads Secret Scanning data sources. Data sources without an app connection are not found, as in TS, whose
// data source query joins the connection.
type Store interface {
	// ListByProjectID lists every type when typ is empty.
	ListByProjectID(ctx context.Context, projectID string, typ models.Type) ([]models.DataSource, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.DataSource, error)
	FindByName(ctx context.Context, projectID, name string) (*models.DataSource, error)
	ListScans(ctx context.Context, dataSourceIDs []uuid.UUID) ([]models.Scan, error)
	CountResources(ctx context.Context, dataSourceIDs []uuid.UUID) (map[uuid.UUID]int, error)
	CountUnresolvedFindings(ctx context.Context, dataSourceIDs []uuid.UUID) (map[uuid.UUID]int, error)
	ListResources(ctx context.Context, dataSourceID uuid.UUID) ([]models.Resource, error)
	ListResourceSummaries(ctx context.Context, dataSourceID uuid.UUID, filter models.ResourceFilter) ([]models.ResourceSummary, int, error)
	ListScanRecords(ctx context.Context, dataSourceID uuid.UUID) ([]models.ScanRecord, error)
	ListScansWithFindings(ctx context.Context, dataSourceID uuid.UUID) ([]models.ScanWithFindings, error)
}
