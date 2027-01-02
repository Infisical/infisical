// Package service records when a service token was last used without writing
// to Postgres on every request (access-token-queue.ts).
//
// Each use overwrites a short-lived key with the time of use and schedules one
// delayed job per token; while that job is pending further uses only refresh
// the key. The job then writes the newest time to the token's row, so a busy
// token costs one UPDATE a minute.
package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"math/rand/v2"
	"time"

	"github.com/infisical/api/internal/domain/platform/accesstokenqueue/store"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	// StatusTTL is KeyStoreTtls.AccessTokenStatusUpdateInSeconds.
	StatusTTL = 120 * time.Second
	// The job runs half a TTL after the first use, give or take the jitter,
	// so the key it reads has not expired.
	flushDelay  = StatusTTL / 2
	flushJitter = 10 * time.Second
)

// StatusKey is KeyStorePrefixes.ServiceTokenStatusUpdate.
func StatusKey(serviceTokenID string) string { return "service-token-status:" + serviceTokenID }

// StatusUpdateJob is the queued request to flush one token's last use.
type StatusUpdateJob struct {
	ServiceTokenID string `json:"serviceTokenId"`
	// EnqueuedAt stands in for the time of use when the key has expired by the time the job runs.
	EnqueuedAt time.Time `json:"enqueuedAt"`
}

type status struct {
	LastUpdatedAt time.Time `json:"lastUpdatedAt"`
}

type KeyStore interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
}

// Queue schedules the flush. Enqueueing a token that already has a pending job must be a no-op.
type Queue interface {
	EnqueueStatusUpdate(ctx context.Context, job StatusUpdateJob, delay time.Duration) error
}

type Deps struct {
	Store    store.Store
	KeyStore KeyStore
	Queue    Queue
}

type Service struct {
	logger   *slog.Logger
	store    store.Store
	keyStore KeyStore
	queue    Queue
	now      func() time.Time
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{
		logger:   logger.With(slog.String("service", "accesstokenqueue")),
		store:    deps.Store,
		keyStore: deps.KeyStore,
		queue:    deps.Queue,
		now:      time.Now,
	}
}

// UpdateServiceTokenStatus notes that the token was used just now.
func (s *Service) UpdateServiceTokenStatus(ctx context.Context, serviceTokenID string) error {
	now := s.now().UTC()
	value, err := json.Marshal(status{LastUpdatedAt: now})
	if err != nil {
		return errutil.InternalServer("Failed to update service token status").WithErrf("UpdateServiceTokenStatus: %w", err)
	}
	if err := s.keyStore.SetItemWithExpiry(ctx, StatusKey(serviceTokenID), StatusTTL, string(value)); err != nil {
		return errutil.InternalServer("Failed to update service token status").WithErrf("UpdateServiceTokenStatus(id=%s): set status: %w", serviceTokenID, err)
	}
	delay := flushDelay - flushJitter + rand.N(2*flushJitter) //nolint:gosec // scheduling jitter, not a secret
	job := StatusUpdateJob{ServiceTokenID: serviceTokenID, EnqueuedAt: now}
	if err := s.queue.EnqueueStatusUpdate(ctx, job, delay); err != nil {
		return errutil.InternalServer("Failed to update service token status").WithErrf("UpdateServiceTokenStatus(id=%s): enqueue: %w", serviceTokenID, err)
	}
	return nil
}

// HandleStatusUpdate is the queue worker: it writes the token's newest use to its row.
func (s *Service) HandleStatusUpdate(ctx context.Context, job StatusUpdateJob) error {
	lastUsed := job.EnqueuedAt
	cached, err := s.keyStore.GetItem(ctx, StatusKey(job.ServiceTokenID))
	if err != nil {
		return errutil.InternalServer("Failed to update access token status").WithErrf("HandleStatusUpdate(id=%s): get status: %w", job.ServiceTokenID, err)
	}
	if cached != "" {
		var st status
		if err := json.Unmarshal([]byte(cached), &st); err != nil {
			return errutil.InternalServer("Failed to update access token status").WithErrf("HandleStatusUpdate(id=%s): parse status: %w", job.ServiceTokenID, err)
		}
		lastUsed = st.LastUpdatedAt
	}
	return s.store.MarkServiceTokenUsed(ctx, job.ServiceTokenID, lastUsed)
}
