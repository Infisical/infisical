// Package store reads an organization's Certificate Manager projects and records its active one.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/models"
)

// Store lookups return (nil, nil) when the row is absent.
type Store interface {
	// ListProjects returns the organization's projects of type cert-manager, in no particular order.
	ListProjects(ctx context.Context, orgID uuid.UUID) ([]models.Project, error)
	IsCertManagerProject(ctx context.Context, projectID string, orgID uuid.UUID) (bool, error)
	FindOrg(ctx context.Context, orgID uuid.UUID) (*models.Org, error)
	SetDefaultProject(ctx context.Context, orgID uuid.UUID, projectID string) error
	// CountResources counts per project; a project with nothing has no entry.
	CountResources(ctx context.Context, projectIDs []string) (map[string]models.ResourceCounts, error)
}
