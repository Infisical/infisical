// Package store persists a project's allowed apps, and revokes the app sessions a save blocks.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/allowedapps/models"
)

type Store interface {
	// FindByProjectID returns nil when the project never saved a choice.
	FindByProjectID(ctx context.Context, projectID string) (*models.Config, error)
	Upsert(ctx context.Context, projectID string, config *models.Config) error
	// LockProject waits for sign-ins being recorded, which hold the lock shared, and makes later ones read the new
	// config.
	LockProject(ctx context.Context, projectID string) error
	LockMcpGatewaysForShare(ctx context.Context, projectID string) error

	// FindActiveAppClientIDs lists the client IDs of the project's live app sessions.
	FindActiveAppClientIDs(ctx context.Context, projectID string) ([]string, error)
	// RevokeActiveByClientIDs revokes the live app sessions of those clients and returns their IDs.
	RevokeActiveByClientIDs(ctx context.Context, projectID string, clientIDs []string, at time.Time) ([]string, error)
}
