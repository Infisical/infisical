// Package store reads and writes agent_vault_sessions and the secrets of what a session carries inline.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/session/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Owner limits a lookup to the sessions one user or machine identity holds. A session on a user's behalf is
// the identity's, so it is never the user's.
type Owner struct {
	UserID     *uuid.UUID
	IdentityID *uuid.UUID
}

// Store holds sessions. Lookups return (nil, nil) when the row is absent.
type Store interface {
	// FindListing finds the project's session with the names it is shown with; owner nil reaches any session.
	FindListing(ctx context.Context, projectID string, id uuid.UUID, owner *Owner, from pgtx.ReadFrom) (*models.Listing, error)
	FindByID(ctx context.Context, projectID string, id uuid.UUID, from pgtx.ReadFrom) (*models.Session, error)
	FindByTokenHash(ctx context.Context, tokenHash string, from pgtx.ReadFrom) (*models.Session, error)
	// RevokeIfActive revokes a live session and returns it, or nil when it was already revoked or orphaned, so two
	// concurrent revokes can't both believe they revoked it.
	RevokeIfActive(ctx context.Context, id uuid.UUID, at time.Time) (*models.Session, error)
	// DeleteInlineSecrets clears the credentials of the services sent with the session and the files of the
	// skills sent with it.
	DeleteInlineSecrets(ctx context.Context, sessionID uuid.UUID) error
	Metadata(ctx context.Context, sessionID uuid.UUID) ([]models.MetadataEntry, error)
}
