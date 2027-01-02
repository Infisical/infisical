//go:build integration

package store_test

import (
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/wait"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/store"
	auditlogtest "github.com/infisical/api/internal/domain/platform/auditlog/testing"
)

// The table the TypeScript backend creates (backend/src/db/clickhouse-migration-runner.ts).
const createAuditLogsTable = `CREATE TABLE IF NOT EXISTS audit_logs
(
    id UUID DEFAULT generateUUIDv7(),
    actor LowCardinality(String),
    actorMetadata String CODEC(ZSTD(3)),
    ipAddress String,
    eventType LowCardinality(String),
    eventMetadata String CODEC(ZSTD(3)),
    userAgent LowCardinality(String),
    userAgentType LowCardinality(String),
    createdAt DateTime64(6) CODEC(DoubleDelta, ZSTD(3)),
    orgId UUID,
    projectId String,
    expiresAt DateTime64(6),
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(createdAt)
PRIMARY KEY (orgId, projectId, createdAt, id)
ORDER BY (orgId, projectId, createdAt, id)
TTL toDateTime(expiresAt)`

func startClickHouse(t *testing.T) string {
	t.Helper()
	ctx := t.Context()
	// A throwaway credential for a container that lives as long as the test.
	user, key := "infisical", uuid.NewString()
	container, err := testcontainers.GenericContainer(ctx, testcontainers.GenericContainerRequest{
		ContainerRequest: testcontainers.ContainerRequest{
			Image:        "clickhouse/clickhouse-server:25.3",
			ExposedPorts: []string{"8123/tcp"},
			Env:          map[string]string{"CLICKHOUSE_USER": user, "CLICKHOUSE_PASSWORD": key, "CLICKHOUSE_DB": "infisical"},
			WaitingFor:   wait.ForHTTP("/ping").WithPort("8123/tcp").WithStartupTimeout(2 * time.Minute),
		},
		Started: true,
	})
	require.NoError(t, err)
	t.Cleanup(func() { _ = testcontainers.TerminateContainer(container) })
	host, err := container.Host(ctx)
	require.NoError(t, err)
	port, err := container.MappedPort(ctx, "8123/tcp")
	require.NoError(t, err)

	endpoint := fmt.Sprintf("http://%s:%s/?database=infisical&query=%s", host, port.Port(), url.QueryEscape(createAuditLogsTable))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, http.NoBody)
	require.NoError(t, err)
	req.Header.Set("X-ClickHouse-User", user)
	req.Header.Set("X-ClickHouse-Key", key)
	res, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	require.Equal(t, http.StatusOK, res.StatusCode, string(body))
	return fmt.Sprintf("http://%s@%s:%s/infisical", url.UserPassword(user, key), host, port.Port())
}

func TestClickHouseStore(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	clickHouseURL := startClickHouse(t)
	// The production default does not wait for an insert to land; a test has to read its own write.
	clickHouse, err := store.NewClickHouse(logger, &http.Client{Timeout: 30 * time.Second}, store.ClickHouseConfig{
		URL: clickHouseURL, TableName: "audit_logs",
		InsertSettings: map[string]string{"async_insert": "1", "wait_for_async_insert": "1", "date_time_input_format": "best_effort"},
	})
	require.NoError(t, err)
	ctx := t.Context()
	require.Equal(t, models.BackendClickHouse, clickHouse.Backend())

	auditlogtest.RunReaderContract(t, clickHouse, clickHouse)

	base := time.Now().UTC().Truncate(time.Microsecond).Add(-time.Hour)
	window := func(org string) *models.Filter {
		return &models.Filter{OrgID: org, StartDate: base.Add(-time.Hour), EndDate: base.Add(time.Hour)}
	}

	t.Run("a stored log reads back as it was written", func(t *testing.T) {
		org := uuid.NewString()
		log := auditlogtest.NewLog(org, base, "get-secret", map[string]any{"secretPath": "/a\tb\\c'd\n", "nested": map[string]any{"n": float64(1)}})
		log.ProjectID, log.UserAgent, log.UserAgentType, log.IPAddress = "project-1", "cli/1.0", "cli", "10.0.0.1"
		require.NoError(t, clickHouse.InsertBatch(ctx, []*models.Log{log}))
		require.NoError(t, clickHouse.InsertBatch(ctx, nil))

		found, err := clickHouse.Find(ctx, window(org), models.Page{Limit: 10})
		require.NoError(t, err)
		require.Len(t, found, 1)
		got := found[0]
		require.Equal(t, log.ID, got.ID)
		require.Equal(t, log.Actor, got.Actor)
		require.Equal(t, log.ActorMetadata, got.ActorMetadata)
		require.Equal(t, log.EventMetadata, got.EventMetadata)
		require.Equal(t, "project-1", got.ProjectID)
		require.Equal(t, "cli/1.0", got.UserAgent)
		require.Equal(t, "cli", got.UserAgentType)
		require.Equal(t, "10.0.0.1", got.IPAddress)
		require.Empty(t, got.ProjectName, "ClickHouse has no projectName column")
		require.WithinDuration(t, log.CreatedAt, got.CreatedAt, 0)
		require.WithinDuration(t, log.ExpiresAt, got.ExpiresAt, 0)

		// Values with characters the parameter encoding escapes still match exactly.
		filter := window(org)
		filter.Secret.SecretPath = "/a\tb\\c'd\n"
		filter.EventTypes = []string{"get-secret", "it's"}
		found, err = clickHouse.Find(ctx, filter, models.Page{Limit: 10})
		require.NoError(t, err)
		require.Len(t, found, 1)
	})

	t.Run("a replayed batch is exported and counted once", func(t *testing.T) {
		org := uuid.NewString()
		log := auditlogtest.NewLog(org, base, "get-secret", map[string]any{})
		require.NoError(t, clickHouse.InsertBatch(ctx, []*models.Log{log}))
		require.NoError(t, clickHouse.InsertBatch(ctx, []*models.Log{log}))

		exported, err := clickHouse.FindOlder(ctx, window(org), nil, 10)
		require.NoError(t, err)
		require.Len(t, exported, 1)
	})

	t.Run("count stops at the limit and an unsafe metadata key is ignored", func(t *testing.T) {
		org := uuid.NewString()
		logs := []*models.Log{
			auditlogtest.NewLog(org, base, "get-secret", map[string]any{}),
			auditlogtest.NewLog(org, base.Add(time.Second), "get-secret", map[string]any{}),
			auditlogtest.NewLog(org, base.Add(2*time.Second), "get-secret", map[string]any{}),
		}
		require.NoError(t, clickHouse.InsertBatch(ctx, logs))
		count, err := clickHouse.CountMatches(ctx, window(org), 100)
		require.NoError(t, err)
		require.Equal(t, 3, count)
		count, err = clickHouse.CountMatches(ctx, window(org), 2)
		require.NoError(t, err)
		require.Equal(t, 2, count)

		filter := window(org)
		filter.EventMetadata = map[string]string{"bad key')": "x"}
		count, err = clickHouse.CountMatches(ctx, filter, 100)
		require.NoError(t, err)
		require.Equal(t, 3, count)
	})

	t.Run("a failed statement is a database error", func(t *testing.T) {
		broken, err := store.NewClickHouse(logger, &http.Client{Timeout: 5 * time.Second}, store.ClickHouseConfig{
			URL: strings.TrimSuffix(clickHouseURL, "/infisical") + "/missing", TableName: "audit_logs",
		})
		require.NoError(t, err)
		_, err = broken.Find(ctx, window(uuid.NewString()), models.Page{Limit: 1})
		require.Error(t, err)
	})
}
