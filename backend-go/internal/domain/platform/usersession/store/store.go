// Package store persists user sessions (auth_token_sessions) and the short-lived record of a refresh
// token rotation in progress.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/usersession/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Page struct {
	Offset int
	Limit  int
}

// Store lookups return nil when no session matches.
type Store interface {
	FindByID(ctx context.Context, key models.Key, from pgtx.ReadFrom) (*models.Session, error)
	FindByIDForAnyUser(ctx context.Context, id string, from pgtx.ReadFrom) (*models.Session, error)
	FindByDevice(ctx context.Context, device models.Device) (*models.Session, error)
	// PageByDevice lists a device's sessions by id, starting after afterID when it is set.
	PageByDevice(ctx context.Context, device models.Device, afterID string, limit int) ([]*models.Session, error)
	// PageByUser lists the most recently used sessions first, with the user's total.
	PageByUser(ctx context.Context, userID string, page Page) (sessions []*models.Session, totalCount int, err error)
	Insert(ctx context.Context, device models.Device) (*models.Session, error)
	// BumpVersions refuses every token the session has issued.
	BumpVersions(ctx context.Context, key models.Key) (*models.Session, error)
	// AdvanceRefreshVersion moves to the next refresh version only if the session is still at expected.
	// It returns nil when another request got there first.
	AdvanceRefreshVersion(ctx context.Context, key models.Key, expected int) (*models.Session, error)
	Delete(ctx context.Context, key models.Key) (deleted int, err error)
	DeleteByUser(ctx context.Context, userID string) error
	DeleteByUserAgent(ctx context.Context, userAgent string) error
	// MarkUsed records use now, unless the session was already used since staleBefore.
	MarkUsed(ctx context.Context, id string, staleBefore time.Time) error
}

// RefreshGrace is the access version a session had when a refresh version was rotated away. A client
// that retries with the rotated token (a lost response, two tabs) is let through while the entry lives.
type RefreshGrace struct {
	SessionID      string
	RefreshVersion int
	AccessVersion  int
}

type GraceCache interface {
	// HoldPending is written before the rotation, long enough to outlive the slowest one.
	HoldPending(ctx context.Context, grace RefreshGrace) error
	// Settle shortens the entry once the rotation's outcome is known.
	Settle(ctx context.Context, grace RefreshGrace) error
	FindAccessVersion(ctx context.Context, sessionID string, refreshVersion int) (accessVersion int, found bool, err error)
}
