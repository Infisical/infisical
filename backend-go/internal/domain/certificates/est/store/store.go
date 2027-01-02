// Package store reads the EST enrollment configurations attached to profiles, application bindings and templates.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/models"
)

type Store interface {
	FindProfile(ctx context.Context, profileID uuid.UUID) (*models.Profile, error)
	FindApplicationBinding(ctx context.Context, applicationID, profileID uuid.UUID) (*models.ApplicationBinding, error)
	FindTemplate(ctx context.Context, templateID uuid.UUID) (*models.Template, error)
}
