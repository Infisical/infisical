// Package store persists proxied services (proxied_services) and their credentials
// (proxied_service_credentials).
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
)

// Store reads and writes proxied services. Lookups return (nil, nil) when the service does not
// exist, and a service whose environment is scheduled for deletion does not exist.
type Store interface {
	FindByID(ctx context.Context, id string) (*models.Service, error)
	FindByName(ctx context.Context, folderID, name string) (*models.Service, error)
	ListByFolder(ctx context.Context, folderID string) ([]*models.Service, error)
	// ListCredentials returns the credentials of the given services.
	ListCredentials(ctx context.Context, serviceIDs []string) ([]models.Credential, error)

	// Save writes the name, host pattern and enabled state, and returns the stored service.
	Save(ctx context.Context, service *models.Service) (*models.Service, error)
	// ReplaceCredentials swaps the service's whole set of credentials and returns the new ones.
	ReplaceCredentials(ctx context.Context, serviceID string, credentials []models.Credential) ([]models.Credential, error)
	Delete(ctx context.Context, id string) error
	// StampLastUsed records that the proxy brokered a request for the service just now.
	StampLastUsed(ctx context.Context, id string) error

	// ListForDashboard returns the services of the folders, ordered by name.
	ListForDashboard(ctx context.Context, filter DashboardFilter) ([]DashboardEntry, error)
	// CountNames counts the distinct service names in the folders.
	CountNames(ctx context.Context, folderIDs []string, search string) (int, error)
}

// DashboardFilter selects the services the secrets overview shows.
type DashboardFilter struct {
	FolderIDs []string
	// Search keeps services whose name contains it, ignoring case.
	Search     string
	Descending bool
	// Limit and Offset page by distinct name, so services sharing a name across environments
	// land on the same page. A zero Limit returns every service.
	Limit  int
	Offset int
}

// DashboardEntry is a service with the environment its folder is in.
type DashboardEntry struct {
	Service         *models.Service
	EnvironmentID   string
	EnvironmentName string
}
