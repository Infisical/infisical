package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/announcement/models"
)

type Store interface {
	FindUserState(context.Context, uuid.UUID) (*models.UserState, error)
	MarkSeen(context.Context, uuid.UUID, string) (*models.UserState, error)
}
