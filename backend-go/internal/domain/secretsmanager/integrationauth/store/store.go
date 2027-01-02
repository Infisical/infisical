// Package store persists integration authorizations in the integration_auths table.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/models"
)

type Store interface {
	// FindByID returns nil when absent.
	FindByID(ctx context.Context, id string) (*models.IntegrationAuth, error)
	// CountByProject counts on the primary, since it guards an insert.
	CountByProject(ctx context.Context, projectID string) (int, error)
	// Create inserts a; an empty ID and zero timestamps are filled by the database.
	Create(ctx context.Context, a *models.IntegrationAuth) (*models.IntegrationAuth, error)
	// Save writes every column of a but its ID, project and creation time; nil when absent.
	Save(ctx context.Context, a *models.IntegrationAuth) (*models.IntegrationAuth, error)
	// Delete removes the authorization and the integrations using it; nil when absent.
	Delete(ctx context.Context, id string) (*models.IntegrationAuth, error)
	// DeleteByIntegration removes every authorization of one integration in a project, with the
	// integrations using them.
	DeleteByIntegration(ctx context.Context, projectID, integration string) ([]models.IntegrationAuth, error)
}
