package store_test

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/store"
)

var discard = slog.New(slog.NewTextHandler(io.Discard, nil))

func TestParseClickHouseSettings(t *testing.T) {
	defaults, err := store.ParseClickHouseSettings("")
	require.NoError(t, err)
	require.Equal(t, map[string]string{"async_insert": "1", "wait_for_async_insert": "0", "date_time_input_format": "best_effort"}, defaults)

	custom, err := store.ParseClickHouseSettings(`{"async_insert":true,"wait_for_async_insert":1,"async_insert_busy_timeout_ms":"200","off":false}`)
	require.NoError(t, err)
	require.Equal(t, map[string]string{"async_insert": "1", "wait_for_async_insert": "1", "async_insert_busy_timeout_ms": "200", "off": "0"}, custom)

	for _, raw := range []string{`[1]`, `not json`, `{"nested":{"a":1}}`} {
		_, err := store.ParseClickHouseSettings(raw)
		require.Error(t, err, raw)
	}
}

func TestNewClickHouse_RefusesBadConfig(t *testing.T) {
	_, err := store.NewClickHouse(discard, http.DefaultClient, store.ClickHouseConfig{URL: "not a url", TableName: "audit_logs"})
	require.Error(t, err)
	_, err = store.NewClickHouse(discard, http.DefaultClient, store.ClickHouseConfig{URL: "http://localhost:8123", TableName: "audit_logs; DROP TABLE x"})
	require.Error(t, err)
}

func TestClickHouse_SendsCredentialsAndBindsValues(t *testing.T) {
	var got *http.Request
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got = r }))
	defer server.Close()
	clickHouse, err := store.NewClickHouse(discard, server.Client(), store.ClickHouseConfig{
		URL: "http://reader:s3cret@" + server.Listener.Addr().String() + "/logs", TableName: "audit_logs",
	})
	require.NoError(t, err)

	start := time.Date(2026, 1, 2, 3, 4, 5, 6000, time.UTC)
	found, err := clickHouse.Find(t.Context(), &models.Filter{
		OrgID: "org-1", StartDate: start, EndDate: start.Add(time.Hour), ProjectID: "p'); DROP TABLE audit_logs --",
	}, models.Page{Limit: 5, Offset: 10})
	require.NoError(t, err)
	require.Empty(t, found)

	query := got.URL.Query()
	require.Equal(t, "reader", got.Header.Get("X-ClickHouse-User"))
	require.Equal(t, "s3cret", got.Header.Get("X-ClickHouse-Key"))
	require.Equal(t, "logs", query.Get("database"))
	require.Equal(t, "UTC", query.Get("session_timezone"))
	require.Equal(t, "2026-01-02 03:04:05.000006", query.Get("param_startDate"))
	require.Equal(t, "p'); DROP TABLE audit_logs --", query.Get("param_projectId"))
	require.NotContains(t, query.Get("query"), "DROP TABLE", "values are bound, never inlined")
	require.Equal(t, "5", query.Get("param_limit"))
	require.Equal(t, "10", query.Get("param_offset"))
}

func TestClickHouse_ServerErrorIsADatabaseError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "Code: 60. DB::Exception: Table does not exist", http.StatusNotFound)
	}))
	defer server.Close()
	clickHouse, err := store.NewClickHouse(discard, server.Client(), store.ClickHouseConfig{URL: server.URL, TableName: "audit_logs"})
	require.NoError(t, err)

	filter := &models.Filter{OrgID: "org-1"}
	_, err = clickHouse.Find(t.Context(), filter, models.Page{Limit: 1})
	require.ErrorContains(t, err, "Failed to read audit logs")
	_, err = clickHouse.CountMatches(t.Context(), filter, 1)
	require.ErrorContains(t, err, "Failed to count audit logs")
	err = clickHouse.InsertBatch(t.Context(), []*models.Log{{ID: "log-1"}})
	require.ErrorContains(t, err, "Failed to store audit logs")
}
