// Package service holds the in-app notification rules: sending, the user's inbox and retention.
// Spec: backend/src/domains/platform/in-app-notifications/ce/services.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	"github.com/infisical/api/internal/domain/platform/inappnotifications/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	// The UI shows no more than this many.
	inboxPageSize = 1000

	pruneBatchSize              = 10_000
	pruneMaxConsecutiveFailures = 3
	prunePause                  = 10 * time.Millisecond
)

// CreateInput is one notification to send. Pods of the previous release may still be reading the
// queue during a rolling deploy, so a new field must be optional.
type CreateInput struct {
	UserID string      `json:"userId"`
	OrgID  string      `json:"orgId,omitempty"`
	Type   models.Type `json:"type"`
	Title  string      `json:"title"`
	Body   string      `json:"body,omitempty"`
	Link   string      `json:"link,omitempty"`
}

// DeliveryQueue hands a batch to the worker, which calls DeliverUserNotifications.
type DeliveryQueue interface {
	Enqueue(ctx context.Context, notifications []CreateInput) error
}

// Stores is what a use case gets bound to its transaction.
type Stores struct {
	Notifications store.Store
}

type Deps struct {
	Store store.Store
	Tx    pgtx.Runner[Stores]
	Queue DeliveryQueue
	// Now and Pause default to the real clock; tests replace them.
	Now   func() time.Time
	Pause func(time.Duration)
}

type Service struct {
	logger *slog.Logger
	store  store.Store
	tx     pgtx.Runner[Stores]
	queue  DeliveryQueue
	now    func() time.Time
	pause  func(time.Duration)
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	s := &Service{
		logger: logger.With(slog.String("service", "in-app-notifications")),
		store:  deps.Store, tx: deps.Tx, queue: deps.Queue, now: deps.Now, pause: deps.Pause,
	}
	if s.now == nil {
		s.now = time.Now
	}
	if s.pause == nil {
		s.pause = time.Sleep
	}
	return s
}

// CreateUserNotifications only enqueues; the worker does the insert. Call it after your own
// transaction commits.
func (s *Service) CreateUserNotifications(ctx context.Context, notifications []CreateInput) error {
	return s.queue.Enqueue(ctx, notifications)
}

// DeliverUserNotifications stores a batch. One notification that breaks a rule fails the whole batch
// before anything is inserted.
func (s *Service) DeliverUserNotifications(ctx context.Context, notifications []CreateInput) error {
	now := s.now()
	created := make([]*models.Notification, len(notifications))
	for i, in := range notifications {
		n, err := models.New(models.NewInput{
			UserID: in.UserID, OrgID: in.OrgID, Type: in.Type, Title: in.Title, Body: in.Body, Link: in.Link,
		}, now)
		if err != nil {
			return err
		}
		created[i] = n
	}
	return s.store.Insert(ctx, created)
}

// PruneExpiredNotifications deletes what is past retention, one short transaction per batch so a big
// backlog never holds a connection or lock for long. It gives up after a few failures in a row; the
// next run picks up the rest.
func (s *Service) PruneExpiredNotifications(ctx context.Context) {
	cutoff := models.RetentionCutoff(s.now())
	consecutiveFailures := 0

	s.logger.InfoContext(ctx, "daily-resource-cleanup: prune notifications started")
	for {
		deleted := 0
		err := s.tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
			var err error
			deleted, err = st.Notifications.DeleteCreatedBefore(ctx, cutoff, pruneBatchSize)
			return err
		})
		if err != nil {
			consecutiveFailures++
			deleted = 0
			s.logger.ErrorContext(ctx, "Failed to delete notification on pruning. Retrying...", slog.Any("error", err))
		} else {
			consecutiveFailures = 0
		}
		s.pause(prunePause)
		if deleted == 0 && (consecutiveFailures == 0 || consecutiveFailures >= pruneMaxConsecutiveFailures) {
			break
		}
	}

	if consecutiveFailures >= pruneMaxConsecutiveFailures {
		s.logger.ErrorContext(ctx, "daily-resource-cleanup: prune notifications completed with persistent errors after 3 retries. Some notifications might not have been pruned.")
		return
	}
	s.logger.InfoContext(ctx, "daily-resource-cleanup: prune notifications completed")
}

// ListNotifications returns what the user sees in the org, newest first. Nothing past retention is
// shown, even when the prune job is behind.
func (s *Service) ListNotifications(ctx context.Context, scope store.InboxScope) ([]*models.Notification, error) {
	now := s.now()
	return s.store.ListVisible(ctx, &store.ListQuery{
		InboxScope: scope, CreatedFrom: models.RetentionCutoff(now), CreatedBefore: now, Limit: inboxPageSize,
	})
}

func notFound() error { return errutil.NotFound("Notification not found") }

// findOwned treats someone else's notification as missing, so its existence is not revealed.
func findOwned(ctx context.Context, s store.Store, userID string, id uuid.UUID) (*models.Notification, error) {
	n, err := s.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if n == nil || !n.BelongsTo(userID) {
		return nil, notFound()
	}
	return n, nil
}

// ChangeReadState marks one of the user's own notifications read or unread.
func (s *Service) ChangeReadState(ctx context.Context, userID string, id uuid.UUID, isRead bool) (*models.Notification, error) {
	var saved *models.Notification
	err := s.tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		n, err := findOwned(ctx, st.Notifications, userID, id)
		if err != nil {
			return err
		}
		if isRead {
			n.MarkAsRead(s.now())
		} else {
			n.MarkAsUnread(s.now())
		}
		saved, err = st.Notifications.Save(ctx, n)
		if err != nil {
			return err
		}
		if saved == nil {
			return notFound()
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return saved, nil
}

func (s *Service) MarkAllAsRead(ctx context.Context, scope store.InboxScope) error {
	return s.store.MarkAllVisibleAsRead(ctx, scope)
}

// DeleteNotification removes one of the user's own notifications and returns it.
func (s *Service) DeleteNotification(ctx context.Context, userID string, id uuid.UUID) (*models.Notification, error) {
	var deleted *models.Notification
	err := s.tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		n, err := findOwned(ctx, st.Notifications, userID, id)
		if err != nil {
			return err
		}
		deleted = n
		return st.Notifications.Delete(ctx, n)
	})
	if err != nil {
		return nil, err
	}
	return deleted, nil
}

// DeleteReadNotifications clears the read notifications the user sees in the org.
func (s *Service) DeleteReadNotifications(ctx context.Context, scope store.InboxScope) error {
	return s.store.DeleteVisibleRead(ctx, scope)
}
