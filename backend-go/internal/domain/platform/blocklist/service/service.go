// Package service keeps this process's copy of Infisical Cloud's blocklist.
// Spec: backend/src/domains/platform/blocklist/ee/ (module.ts and services/blocklist/service.ts).
//
// The blocklist owns no tables: each process holds the list in memory and refreshes it on a timer.
// Self-hosted instances never load it.
package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/infisical/api/internal/domain/platform/blocklist/models"
)

const (
	refreshInterval          = 5 * time.Minute
	initialLoadRetryInterval = 30 * time.Second

	syncJobName        = "cloud-blocklist-sync"
	initialLoadJobName = "cloud-blocklist-initial-load"
)

// Source is the License Server's blocklist endpoint. A nil reply means the instance has no cloud
// connection; an error means the server could not be read.
type Source interface {
	Blocklist(ctx context.Context) (json.RawMessage, error)
}

// StartRefresh schedules task on this process every interval and returns what stops it.
type StartRefresh func(name string, interval time.Duration, task func(ctx context.Context) error) (stop func(), err error)

type Deps struct {
	Source  Source
	IsCloud bool
	// Now is the clock entries expire against; time.Now when nil.
	Now func() time.Time
}

type Service struct {
	logger  *slog.Logger
	deps    *Deps
	current atomic.Pointer[models.Blocklist]
	loaded  atomic.Bool
}

// New returns a service with an empty list; call Load before serving requests.
func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	s := &Service{logger: logger.With(slog.String("service", "blocklist")), deps: deps}
	s.current.Store(models.Empty())
	return s
}

// Load reads the list before the process serves requests. A failure leaves it empty rather than
// blocking boot, or every request, while the License Server is down.
func (s *Service) Load(ctx context.Context) {
	if !s.deps.IsCloud {
		return
	}
	if err := s.Refresh(ctx); err != nil {
		s.logger.ErrorContext(ctx, "blocklist: initial load from the License Server failed; starting with an empty list", "error", err)
	}
}

// FindBlock returns the block that applies to subject right now, or nil.
func (s *Service) FindBlock(subject models.Subject) *models.Match {
	return s.current.Load().FindBlock(subject, s.deps.Now())
}

// Refresh replaces the list with what the License Server publishes. On an error the last list
// stays in place.
func (s *Service) Refresh(ctx context.Context) error {
	raw, err := s.deps.Source.Blocklist(ctx)
	if err != nil {
		return err
	}
	if raw != nil {
		entries, skipped, err := ParseFeed(raw)
		if err != nil {
			return err
		}
		if skipped > 0 {
			s.logger.WarnContext(ctx, "blocklist: skipped unreadable entries from the License Server", "skipped", skipped)
		}
		s.current.Store(models.Restore(entries))
	}
	s.loaded.Store(true)
	return nil
}

// StartBackgroundSync schedules the refresh and returns what stops it. It does nothing on a
// self-hosted instance.
func (s *Service) StartBackgroundSync(start StartRefresh) (stop func(), err error) {
	if !s.deps.IsCloud {
		return func() {}, nil
	}
	stopSync, err := start(syncJobName, refreshInterval, s.Refresh)
	if err != nil {
		return nil, err
	}
	if s.loaded.Load() {
		return stopSync, nil
	}

	// A process that booted without a list enforces nothing, so it retries quickly until the first load succeeds.
	var (
		stopRetry     func()
		stopRetryOnce sync.Once
		retryStarted  = make(chan struct{})
		selfStop      sync.WaitGroup
	)
	stopRetry, err = start(initialLoadJobName, initialLoadRetryInterval, func(ctx context.Context) error {
		if !s.loaded.Load() {
			if err := s.Refresh(ctx); err != nil {
				return err
			}
		}
		// Stopping waits for the run in progress, which is this one, so it cannot be done inline.
		selfStop.Go(func() {
			<-retryStarted
			stopRetryOnce.Do(stopRetry)
		})
		return nil
	})
	if err != nil {
		stopSync()
		return nil, err
	}
	close(retryStarted)
	return func() {
		stopSync()
		stopRetryOnce.Do(stopRetry)
		selfStop.Wait()
	}, nil
}
