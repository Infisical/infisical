// Package store reads and writes scim_tokens and scim_events.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type TokenStore interface {
	// FindByID returns (nil, nil) when no token has the id, including an id that is not a UUID.
	FindByID(ctx context.Context, id string, from pgtx.ReadFrom) (*models.Token, error)
	ListByOrgID(ctx context.Context, orgID uuid.UUID) ([]*models.Token, error)
	// CountInOrgTree counts the tokens of the root org and its sub-organizations.
	CountInOrgTree(ctx context.Context, rootOrgID uuid.UUID, from pgtx.ReadFrom) (int, error)
	// ListExpiring pages, by id, through the unnotified tokens that expire within a week.
	ListExpiring(ctx context.Context, limit, offset int, from pgtx.ReadFrom) ([]*models.Token, error)
	Insert(ctx context.Context, token *models.Token) (*models.Token, error)
	MarkExpiryNotified(ctx context.Context, ids []string) error
	// Delete returns the deleted token, or (nil, nil) when there was none.
	Delete(ctx context.Context, id string) (*models.Token, error)
}

type EventStore interface {
	// Insert stamps the event with the database's clock, which picks the partition.
	Insert(ctx context.Context, event *models.Event) (*models.Event, error)
	// ListSince returns the org's events from since until now, newest first.
	ListSince(ctx context.Context, orgID uuid.UUID, since time.Time, limit, offset int, from pgtx.ReadFrom) ([]*models.Event, error)
}
