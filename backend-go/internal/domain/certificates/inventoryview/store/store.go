package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/inventoryview/models"
)

// ErrDuplicateName is returned by Create and Update when the scope already has a view with that name.
var ErrDuplicateName = errors.New("inventory view name taken")

type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.View, error)
	// ListVisible returns the shared views of the scope and the user's own unshared ones, by name.
	// A nil applicationID is the project-wide scope.
	ListVisible(ctx context.Context, projectID string, userID uuid.UUID, applicationID *uuid.UUID) ([]*models.View, error)
	Create(ctx context.Context, v *models.View) (*models.View, error)
	Update(ctx context.Context, v *models.View) (*models.View, error)
	Delete(ctx context.Context, id uuid.UUID) error
}
