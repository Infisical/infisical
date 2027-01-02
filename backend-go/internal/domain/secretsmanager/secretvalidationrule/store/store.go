// Package store persists secret validation rules in secret_validation_rules.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
)

type NewRule struct {
	Name            string
	Description     *string
	ProjectID       string
	EnvID           *uuid.UUID
	SecretPath      string
	Type            models.Type
	IsActive        bool
	EncryptedInputs []byte
}

// Patch holds the fields an update changes; a nil field is left alone. EnvID is set together with
// SetEnv so an update can move a rule to every environment.
type Patch struct {
	Name            *string
	Description     **string
	SetEnv          bool
	EnvID           *uuid.UUID
	SecretPath      *string
	IsActive        *bool
	EncryptedInputs []byte
}

// Filter selects rules of a project; a nil field does not filter.
type Filter struct {
	ProjectID  string
	Type       *models.Type
	ActiveOnly bool
}

// Store reads only rules of live projects. Lookups return (nil, nil) for a missing row.
type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Rule, error)
	List(ctx context.Context, f Filter) ([]*models.Rule, error)
	// CountInEnv counts the project's rules for one environment, or those for every environment when envID is nil.
	CountInEnv(ctx context.Context, projectID string, envID *uuid.UUID) (int, error)
	Create(ctx context.Context, rule NewRule) (*models.Rule, error)
	Update(ctx context.Context, id uuid.UUID, patch Patch) (*models.Rule, error)
	Delete(ctx context.Context, id uuid.UUID) error
}
