package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/projectbot/models"
)

// Missing rows return (nil, nil). CreateIfMissing returns the existing bot if the project already has one.
type Store interface {
	FindByID(ctx context.Context, id string) (*models.Bot, error)
	FindByProject(ctx context.Context, projectID string) (*models.Bot, error)
	CreateIfMissing(ctx context.Context, bot *models.Bot) (*models.Bot, error)
	SaveActivation(ctx context.Context, bot *models.Bot) (*models.Bot, error)
	SaveRotatedKeys(ctx context.Context, bot *models.Bot) (*models.Bot, error)
}
