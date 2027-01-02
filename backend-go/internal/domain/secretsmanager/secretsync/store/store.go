// Package store persists secret syncs in the secret_syncs table.
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
)

// ErrNameTaken is returned by Create and Save when the project already has a sync with the name.
var ErrNameTaken = errors.New("secret sync name taken")

// Filter narrows List. Zero fields do not filter.
type Filter struct {
	ProjectID   string
	Destination models.Destination
	FolderIDs   []uuid.UUID
}

// Store reads and writes syncs joined with their folder, environment and connection. A sync whose
// project or environment is being deleted is not returned, as in the TS DAL.
type Store interface {
	Create(ctx context.Context, sync *models.SecretSync) (*models.SecretSync, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.SecretSync, error)
	FindByName(ctx context.Context, projectID, name string) (*models.SecretSync, error)
	List(ctx context.Context, filter Filter) ([]*models.SecretSync, error)
	ListByDestinationAndOrg(ctx context.Context, destination models.Destination, orgID uuid.UUID) ([]*models.SecretSync, error)
	Save(ctx context.Context, sync *models.SecretSync) (*models.SecretSync, error)
	// SaveJob writes only the status columns of one job (and lastSyncResult for a sync job), so a
	// running job never overwrites an edit made while it ran. Nil when the sync is gone.
	SaveJob(ctx context.Context, sync *models.SecretSync, kind models.JobKind) (*models.SecretSync, error)
	Delete(ctx context.Context, id uuid.UUID) error
	CountByOrg(ctx context.Context, orgID uuid.UUID) (int, error)
	// CountByProject reads the primary: it guards a create against the per-project limit.
	CountByProject(ctx context.Context, projectID string) (int, error)
}
