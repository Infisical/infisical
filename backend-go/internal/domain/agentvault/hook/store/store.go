package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/hook/models"
)

// ErrNameTaken is a create or rename that lost a race for a name on the project's unique index.
var ErrNameTaken = errors.New("hook: name taken")

// ListFilter selects a page of a project's hooks; Search matches the name or URL, case-insensitively.
type ListFilter struct {
	ProjectID string
	Search    string
	Limit     int
	Offset    int
}

// Store persists agent_vault_hooks and the hook columns of the services that use them.
type Store interface {
	List(ctx context.Context, filter ListFilter) ([]*models.Hook, int, error)
	FindByID(ctx context.Context, projectID string, id uuid.UUID) (*models.Hook, error)
	// FindByName matches case-insensitively, skipping excludeID when it is set.
	FindByName(ctx context.Context, projectID, name string, excludeID *uuid.UUID) (*models.Hook, error)
	Create(ctx context.Context, hook *models.Hook) (*models.Hook, error)
	Update(ctx context.Context, hook *models.Hook) (*models.Hook, error)
	Delete(ctx context.Context, id uuid.UUID) error
	LockByID(ctx context.Context, projectID string, id uuid.UUID) (*models.Hook, error)

	// FindUsedBy returns, for each hook, the non-inline services using it that reach covers, ordered by name.
	FindUsedBy(ctx context.Context, hookIDs []uuid.UUID, reach avmodels.Reach) (map[uuid.UUID][]models.ServiceRef, error)
	// LockServiceNames takes the project's service-names lock, which service writes take before a service and a hook.
	LockServiceNames(ctx context.Context, projectID string) error
	// LockServicesUsing locks the project's non-inline services using the hook, in id order.
	LockServicesUsing(ctx context.Context, projectID string, hookID uuid.UUID) ([]models.ServiceRef, error)
	// DetachFromServices clears the hook and its narrowing from the services.
	DetachFromServices(ctx context.Context, serviceIDs []uuid.UUID) error
}

// ReachesNothing reports a reach holding no bundle and no service grant, for which no service is listed.
func ReachesNothing(reach avmodels.Reach) bool {
	return !reach.AccessBundles.All && len(reach.AccessBundles.IDs) == 0 &&
		!reach.GrantedServices.All && len(reach.GrantedServices.IDs) == 0
}
