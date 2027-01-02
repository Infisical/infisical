package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificateprofile/models"
)

type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Profile, error)
	FindBySlug(ctx context.Context, projectID, slug string) (*models.Profile, error)
	FindDetails(ctx context.Context, id uuid.UUID) (*models.Details, error)
	// Delete removes the profile and returns it as it was, or nil when it did not exist.
	// List returns the project's matching profiles with their configuration, newest first.
	List(ctx context.Context, filter ListFilter) ([]*models.Details, error)
	Delete(ctx context.Context, id uuid.UUID) (*models.Profile, error)
}

// ListFilter narrows a project's profiles. IDs nil means any profile; an empty IDs matches none.
type ListFilter struct {
	ProjectID      string
	IDs            []uuid.UUID
	Search         string
	EnrollmentType models.EnrollmentType
	IssuerType     models.IssuerType
	CAID           *uuid.UUID
}
