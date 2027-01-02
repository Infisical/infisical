// Package store persists PAM device verifications in pam_device_verifications.
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/deviceposture/models"
)

// Store is device verification persistence. Lookups return (nil, nil) for a missing verification.
type Store interface {
	Create(ctx context.Context, v *models.Verification) (*models.Verification, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Verification, error)
}

// ErrCodeTaken is a create refused because another pending verification already has the code.
var ErrCodeTaken = errors.New("device verification code is taken")
