package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/models"
)

type Store interface {
	// UpsertPending reopens the requester's earlier request for the project, replacing its comment and
	// creation time, or inserts a new one.
	UpsertPending(ctx context.Context, request *models.Request) (*models.Request, error)
	// ListPendingInOrg lists the requester's pending requests for projects of the org.
	ListPendingInOrg(ctx context.Context, requesterUserID, orgID uuid.UUID) ([]models.Pending, error)
}
