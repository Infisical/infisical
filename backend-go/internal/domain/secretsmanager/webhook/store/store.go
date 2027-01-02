// Package store defines persistence for project webhooks and its Postgres implementation.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
)

// Store is the persistence contract. Every implementation (Postgres, the in-memory fake) must pass
// webhooktest.RunStoreContract. Webhooks of environments pending deletion are invisible.
//
// Lookups return (nil, nil) when nothing matches; the service decides whether that is a NotFound.
type Store interface {
	Create(ctx context.Context, hook *models.Webhook) (*models.Webhook, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Webhook, error)
	// List returns a project's webhooks oldest first. An empty environment slug or secret path
	// does not filter.
	List(ctx context.Context, projectID, environment, secretPath string) ([]*models.Webhook, error)
	// CountByProject reads the primary: it guards a create.
	CountByProject(ctx context.Context, projectID string) (int, error)
	FindEnvironment(ctx context.Context, projectID, slug string) (*models.Environment, error)
	// Save writes the disabled flag, events filter and last delivery outcome.
	Save(ctx context.Context, hook *models.Webhook) (*models.Webhook, error)
	Delete(ctx context.Context, id uuid.UUID) (*models.Webhook, error)
}
