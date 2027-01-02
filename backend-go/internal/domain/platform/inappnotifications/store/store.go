// Package store defines persistence for in-app notifications and its Postgres implementation.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/models"
)

// InboxScope selects what a user sees in one org: that org's notifications and the ones tied to no org.
type InboxScope struct {
	UserID string
	OrgID  string
}

type ListQuery struct {
	InboxScope
	CreatedFrom   time.Time // inclusive
	CreatedBefore time.Time // exclusive
	Limit         int
}

// Store is the persistence contract. Every implementation (Postgres, the
// in-memory fake) must pass inappnotificationstest.RunStoreContract.
type Store interface {
	Insert(ctx context.Context, notifications []*models.Notification) error
	// FindByID returns (nil, nil) when the row is absent.
	FindByID(ctx context.Context, id uuid.UUID) (*models.Notification, error)
	// ListVisible returns newest first.
	ListVisible(ctx context.Context, query ListQuery) ([]*models.Notification, error)
	// Save persists the read state and returns the stored row, or (nil, nil) when the row is gone.
	Save(ctx context.Context, notification *models.Notification) (*models.Notification, error)
	Delete(ctx context.Context, notification *models.Notification) error
	MarkAllVisibleAsRead(ctx context.Context, scope InboxScope) error
	DeleteVisibleRead(ctx context.Context, scope InboxScope) error
	// DeleteCreatedBefore removes at most limit rows and returns how many. Call it inside InTx:
	// the Postgres implementation raises the statement timeout for the transaction only.
	DeleteCreatedBefore(ctx context.Context, cutoff time.Time, limit int) (int, error)
	// InTx runs work on a Store bound to one transaction, committed when work returns nil.
	InTx(ctx context.Context, work func(tx Store) error) error
}
