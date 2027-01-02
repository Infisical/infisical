package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/models"
)

type Store interface {
	FindLive(ctx context.Context, id uuid.UUID) (*models.HoneyToken, error)
	// FolderLocation is nil when the folder is gone, belongs to another project, or its environment is pending deletion.
	FolderLocation(ctx context.Context, projectID string, folderID uuid.UUID) (*models.Location, error)
	// CountLiveByOrg counts unrevoked live tokens in the organization's projects that are not pending deletion.
	CountLiveByOrg(ctx context.Context, orgID uuid.UUID) (int, error)
	// ListEvents lists newest first the events after since (every event when nil).
	ListEvents(ctx context.Context, honeyTokenID uuid.UUID, since *time.Time, offset, limit int) ([]models.Event, error)
	CountEvents(ctx context.Context, honeyTokenID uuid.UUID, since *time.Time) (int, error)
}
