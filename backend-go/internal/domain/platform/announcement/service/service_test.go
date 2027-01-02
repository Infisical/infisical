package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/announcement/models"
	"github.com/infisical/api/internal/domain/platform/announcement/service"
	announcementtest "github.com/infisical/api/internal/domain/platform/announcement/testing"
)

type source struct {
	calls int
	rows  []models.Announcement
	err   error
}

func (s *source) FetchRecent(context.Context) ([]models.Announcement, error) {
	s.calls++
	return s.rows, s.err
}

type cache struct {
	data   string
	ttl    time.Duration
	err    error
	writes int
}

func (c *cache) LookupItem(_ context.Context, key string) (string, bool, error) {
	if key != "announcements:recent" {
		return "", false, errors.New("incorrect cache key")
	}
	return c.data, c.data != "", c.err
}

func (c *cache) SetItemWithExpiry(_ context.Context, key string, ttl time.Duration, value string) error {
	if key != "announcements:recent" {
		return errors.New("incorrect cache key")
	}
	c.writes++
	c.ttl, c.data = ttl, value
	return c.err
}

func TestListRecent_GracePeriodAndUserState(t *testing.T) {
	now := time.Now()
	newID, oldID := uuid.New(), uuid.New()
	st := announcementtest.NewFakeStore(map[uuid.UUID]models.UserState{
		newID: {CreatedAt: now.Add(-7*24*time.Hour + time.Millisecond)}, oldID: {CreatedAt: now.Add(-7 * 24 * time.Hour)},
	})
	c, s := &cache{}, &source{rows: []models.Announcement{{ID: "new"}}}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Users: st, Bundle: fstest.MapFS{}, Cache: c, Contentful: s, Enabled: true, Now: func() time.Time { return now }})
	seen, err := svc.MarkSeen(t.Context(), newID, "not-in-the-feed")
	require.NoError(t, err)
	require.Equal(t, "not-in-the-feed", *seen)
	rows, seen, err := svc.ListRecent(t.Context(), newID)
	require.NoError(t, err)
	require.Empty(t, rows)
	require.Equal(t, "not-in-the-feed", *seen)
	require.Zero(t, s.calls)
	_, err = svc.MarkSeen(t.Context(), uuid.New(), "no-user")
	require.ErrorContains(t, err, "User not found")
	rows, seen, err = svc.ListRecent(t.Context(), oldID)
	require.NoError(t, err)
	require.Nil(t, seen)
	require.Len(t, rows, 1)
	require.Equal(t, time.Hour, c.ttl)
	rows, seen, err = svc.ListRecent(t.Context(), uuid.New())
	require.NoError(t, err)
	require.Nil(t, seen)
	require.Len(t, rows, 1)
	require.Equal(t, 1, s.calls)
	_, seen, err = svc.ListRecent(t.Context(), newID)
	require.NoError(t, err)
	require.Equal(t, "not-in-the-feed", *seen)
}

func TestListRecent_UsesAnImmutableBundleBeforeCache(t *testing.T) {
	bundle := fstest.MapFS{"announcements.json": {Data: []byte(`[
		{"id":"0","link":"javascript:alert(1)"},{"id":"1","link":"https://example.com"},{"id":"2","link":"mailto:a@example.com"},
		{"id":"3"},{"id":"4"},{"id":"5"}]`)}}
	c, s := &cache{data: `[{"id":"cache"}]`}, &source{}
	d := service.Deps{Users: announcementtest.NewFakeStore(nil), Bundle: bundle, Cache: c, Contentful: s, Enabled: true}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &d)
	rows, _, err := svc.ListRecent(t.Context(), uuid.New())
	require.NoError(t, err)
	require.Len(t, rows, 5)
	require.Equal(t, "0", rows[0].ID)
	require.Nil(t, rows[0].Link)
	require.Equal(t, "https://example.com", *rows[1].Link)
	require.Nil(t, rows[2].Link)
	bundle["announcements.json"].Data = []byte(`[]`)
	rows, _, err = svc.ListRecent(t.Context(), uuid.New())
	require.NoError(t, err)
	require.Len(t, rows, 5)
	svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &d)
	rows, _, err = svc.ListRecent(t.Context(), uuid.New())
	require.NoError(t, err)
	require.Exactly(t, []models.Announcement{}, rows)
	d.Enabled = false
	d.Bundle = nil
	svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &d)
	rows, _, err = svc.ListRecent(t.Context(), uuid.New())
	require.NoError(t, err)
	require.Empty(t, rows)
	require.Zero(t, s.calls)
	require.Zero(t, c.writes)
}

func TestListRecent_NegativeCacheAndCacheErrors(t *testing.T) {
	c, s := &cache{data: "not-json"}, &source{err: errors.New("outage")}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Users: announcementtest.NewFakeStore(nil),
		Bundle: fstest.MapFS{"announcements.json": {Data: []byte("bad bundle")}}, Cache: c, Contentful: s, Enabled: true})
	for range 2 {
		rows, _, err := svc.ListRecent(t.Context(), uuid.New())
		require.NoError(t, err)
		require.Exactly(t, []models.Announcement{}, rows)
	}
	require.Equal(t, 1, s.calls)
	require.Equal(t, "[]", c.data)
	require.Equal(t, 5*time.Minute, c.ttl)
	c.err = errors.New("cache unavailable")
	s.err = nil
	s.rows = []models.Announcement{{ID: "fresh"}}
	rows, _, err := svc.ListRecent(t.Context(), uuid.New())
	require.NoError(t, err)
	require.Len(t, rows, 1)
	require.Equal(t, "fresh", rows[0].ID)
	require.Equal(t, 2, c.writes)
}

type doer func(*http.Request) (*http.Response, error)

func (d doer) Do(r *http.Request) (*http.Response, error) { return d(r) }

func TestContentful_FetchRecentMapsEntriesAndRetries(t *testing.T) {
	calls := 0
	client := doer(func(r *http.Request) (*http.Response, error) {
		calls++
		require.Equal(t, http.MethodGet, r.Method)
		require.Equal(t, "cdn.contentful.com", r.URL.Host)
		require.Equal(t, "/spaces/space/environments/master/entries", r.URL.Path)
		require.Equal(t, "5", r.URL.Query().Get("limit"))
		require.Equal(t, "1", r.URL.Query().Get("include"))
		require.Equal(t, "featureUpdate", r.URL.Query().Get("content_type"))
		require.Equal(t, "-fields.published", r.URL.Query().Get("order"))
		require.Equal(t, "Bearer placeholder", r.Header.Get("Authorization"))
		if calls == 1 {
			return &http.Response{StatusCode: 429, Body: http.NoBody}, nil
		}
		return &http.Response{StatusCode: 200, Body: reader(`{"items":[
			{"sys":{"id":"first"},"fields":{"title":"Title","body":"Body","published":"2026-01-01","image":{"sys":{"id":"img"}},"link":"javascript:alert(1)"}},
			{"sys":{"id":"incomplete"},"fields":{"title":"Title"}},
			{"sys":{"id":"last"},"fields":{"title":"T","body":"B","published":"2025-12-31","link":"https://example.org","linkLabel":"More"}}],
			"includes":{"Asset":[{"sys":{"id":"img"},"fields":{"file":{"url":"//images.example/first.png"}}}]}}`)}, nil
	})
	rows, err := service.NewContentful(client, "space", "master", "placeholder").FetchRecent(t.Context())
	require.NoError(t, err)
	require.Equal(t, 2, calls)
	require.Len(t, rows, 2)
	require.Equal(t, "first", rows[0].ID)
	require.Equal(t, "https://images.example/first.png", *rows[0].ImageURL)
	require.Nil(t, rows[0].Link)
	require.Nil(t, rows[1].ImageURL)
	require.Equal(t, "https://example.org", *rows[1].Link)
	require.Equal(t, "More", *rows[1].LinkLabel)
	rows, err = service.NewContentful(client, "", "master", "").FetchRecent(t.Context())
	require.NoError(t, err)
	require.Empty(t, rows)
	require.Equal(t, 2, calls)
}

func TestContentful_FetchRecentDoesNotRetryPermanentFailure(t *testing.T) {
	calls := 0
	client := doer(func(_ *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: 401, Body: http.NoBody}, nil
	})
	_, err := service.NewContentful(client, "space", "master", "placeholder").FetchRecent(t.Context())
	require.ErrorContains(t, err, "HTTP 401")
	require.Equal(t, 1, calls)
}

func reader(s string) io.ReadCloser { return io.NopCloser(strings.NewReader(s)) }
