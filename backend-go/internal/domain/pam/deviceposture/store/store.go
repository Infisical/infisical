// Package store persists PAM device verifications in pam_device_verifications.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/deviceposture/models"
)

// Store is device verification persistence. Lookups return (nil, nil) for a missing verification.
type Store interface {
	Create(ctx context.Context, v *models.Verification) (*models.Verification, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Verification, error)
}
