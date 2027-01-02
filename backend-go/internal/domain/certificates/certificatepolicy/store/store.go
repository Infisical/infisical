package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/models"
)

// ListFilter narrows a project's policies. IDs nil means any policy; an empty IDs matches none.
type ListFilter struct {
	ProjectID string
	Search    string
	IDs       []string
}

// BoundProfile is a certificate profile issuing under a policy, with the defaults a policy change must keep valid.
type BoundProfile struct {
	ID                       string
	Slug                     string
	DeclaresCustomExtensions bool
	DefaultSANs              []models.DefaultSAN
}

type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Policy, error)
	FindByName(ctx context.Context, projectID, name string) (*models.Policy, error)
	// List returns the matching policies, newest first.
	List(ctx context.Context, filter ListFilter) ([]*models.Policy, error)
	Create(ctx context.Context, policy *models.Policy) (*models.Policy, error)
	Update(ctx context.Context, policy *models.Policy) (*models.Policy, error)
	Delete(ctx context.Context, id uuid.UUID) error
	// IsInUse reports whether a profile or an issued certificate references the policy.
	IsInUse(ctx context.Context, id uuid.UUID) (bool, error)
	BoundProfiles(ctx context.Context, id uuid.UUID) ([]BoundProfile, error)
	LockByID(ctx context.Context, id uuid.UUID) error
	HasMicrosoftAutoenrollmentProfiles(ctx context.Context, id uuid.UUID) (bool, error)
	// CountInOrgTree counts the policies of the live Certificate Manager projects of the org's whole tree.
	CountInOrgTree(ctx context.Context, orgID uuid.UUID) (int, error)
}
