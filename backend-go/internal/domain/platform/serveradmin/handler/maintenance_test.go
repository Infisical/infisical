package handler_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/serveradmin/service"
	"github.com/infisical/api/internal/platform/auth"
)

type fakeCache struct {
	invalidated  []service.CacheType
	invalidating bool
	events       int
}

func (f *fakeCache) Invalidate(_ context.Context, cacheType service.CacheType) error {
	f.invalidated = append(f.invalidated, cacheType)
	return nil
}

func (f *fakeCache) IsInvalidating(context.Context) (bool, error) { return f.invalidating, nil }

type fakeTelemetry struct{ cache *fakeCache }

func (f fakeTelemetry) InvalidateCache(context.Context, *auth.Identity) { f.cache.events++ }

type fakeCron struct{ ran []string }

func (f *fakeCron) RunNow(_ context.Context, name string) error {
	f.ran = append(f.ran, name)
	return nil
}

func TestInvalidateCache(t *testing.T) {
	admin := &auth.Identity{Actor: auth.ActorTypeUser, IsSuperAdmin: true}

	t.Run("a server admin starts the job", func(t *testing.T) {
		s := newServer()
		s.auth.caller = admin
		status, raw := s.serve(t, http.MethodPost, "/api/v1/admin/invalidate-cache", `{"type":"secrets"}`)
		require.Equal(t, http.StatusOK, status)
		require.JSONEq(t, `{"message":"Cache invalidation job started"}`, string(raw))
		require.Equal(t, []service.CacheType{service.CacheSecrets}, s.cache.invalidated)
		require.Equal(t, 1, s.cache.events)
	})

	t.Run("an unknown cache type is refused", func(t *testing.T) {
		s := newServer()
		s.auth.caller = admin
		status, _ := s.serve(t, http.MethodPost, "/api/v1/admin/invalidate-cache", `{"type":"everything"}`)
		require.Equal(t, http.StatusUnprocessableEntity, status)
		require.Empty(t, s.cache.invalidated)
	})

	t.Run("a non-admin is refused and nothing is queued", func(t *testing.T) {
		s := newServer()
		s.auth.caller = &auth.Identity{Actor: auth.ActorTypeUser}
		status, _ := s.serve(t, http.MethodPost, "/api/v1/admin/invalidate-cache", `{"type":"all"}`)
		require.Equal(t, http.StatusForbidden, status)
		require.Empty(t, s.cache.invalidated)
		require.Zero(t, s.cache.events)
	})

	t.Run("status reports a running invalidation", func(t *testing.T) {
		s := newServer()
		s.auth.caller = admin
		s.cache.invalidating = true
		status, raw := s.getPath(t, "/api/v1/admin/invalidating-cache-status")
		require.Equal(t, http.StatusOK, status)
		require.JSONEq(t, `{"invalidating":true}`, string(raw))
	})
}

func TestTriggerCronJob(t *testing.T) {
	admin := &auth.Identity{Actor: auth.ActorTypeUser, IsSuperAdmin: true}

	t.Run("runs a known job when triggering is allowed", func(t *testing.T) {
		s := newServer()
		s.auth.caller = admin
		s.instance.AllowCronJobTrigger = true
		status, raw := s.serve(t, http.MethodPost, "/api/v1/admin/cron-jobs/daily-resource-cleanup/trigger", "")
		require.Equal(t, http.StatusOK, status)
		require.JSONEq(t, `{"jobName":"daily-resource-cleanup"}`, string(raw))
		require.Equal(t, []string{"daily-resource-cleanup"}, s.cron.ran)
	})

	t.Run("refuses when the instance turns triggering off", func(t *testing.T) {
		s := newServer()
		s.auth.caller = admin
		status, raw := s.serve(t, http.MethodPost, "/api/v1/admin/cron-jobs/daily-resource-cleanup/trigger", "")
		require.Equal(t, http.StatusForbidden, status)
		require.Contains(t, string(raw), "Set ALLOW_CRON_JOB_TRIGGER=true to allow it.")
		require.Empty(t, s.cron.ran)
	})

	t.Run("refuses an unknown job name", func(t *testing.T) {
		s := newServer()
		s.auth.caller = admin
		s.instance.AllowCronJobTrigger = true
		status, raw := s.serve(t, http.MethodPost, "/api/v1/admin/cron-jobs/not-a-job/trigger", "")
		require.Equal(t, http.StatusUnprocessableEntity, status)
		require.Contains(t, string(raw), "received 'not-a-job'")
		require.Empty(t, s.cron.ran)
	})

	t.Run("a non-admin is refused", func(t *testing.T) {
		s := newServer()
		s.auth.caller = &auth.Identity{Actor: auth.ActorTypeUser}
		s.instance.AllowCronJobTrigger = true
		status, _ := s.serve(t, http.MethodPost, "/api/v1/admin/cron-jobs/daily-resource-cleanup/trigger", "")
		require.Equal(t, http.StatusForbidden, status)
		require.Empty(t, s.cron.ran)
	})
}
