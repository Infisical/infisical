package store

import (
	"context"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/suborg/models"
)

type Store interface {
	Create(ctx context.Context, org *models.Record) error
	Delete(ctx context.Context, root, id uuid.UUID) (bool, error)
	HasMember(ctx context.Context, id uuid.UUID, actor accesscontrol.Actor) (bool, error)
	AddMember(ctx context.Context, id uuid.UUID, actor accesscontrol.Actor, role string) error
}
