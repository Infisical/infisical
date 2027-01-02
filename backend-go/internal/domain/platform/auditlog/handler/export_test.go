package handler_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
)

func (f *fixture) download(t *testing.T, url string) *httptest.ResponseRecorder {
	t.Helper()
	res := httptest.NewRecorder()
	f.mux.ServeHTTP(res, httptest.NewRequestWithContext(context.Background(), http.MethodGet, url, http.NoBody))
	return res
}

func TestExportOrganizationAuditLogs_JSONFileHoldsTheListShapeAndRecordsTheExport(t *testing.T) {
	f := newFixture(t)
	f.seed(t, "p1")

	res := f.download(t, "/api/v1/organization/audit-logs/export?actorType=user")
	require.Equal(t, http.StatusOK, res.Code, res.Body.String())
	require.Equal(t, "application/json; charset=utf-8", res.Header().Get("Content-Type"))
	require.Equal(t, `attachment; filename="audit-logs-`+time.Now().UTC().Format("2006-01-02")+`.json"`, res.Header().Get("Content-Disposition"))
	require.Equal(t, "1", res.Header().Get("X-Audit-Log-Export-Count"))
	require.Equal(t, "false", res.Header().Get("X-Audit-Log-Export-Truncated"))
	require.Equal(t, "nosniff", res.Header().Get("X-Content-Type-Options"))
	require.True(t, strings.HasPrefix(res.Body.String(), "[\n{"))
	require.True(t, strings.HasSuffix(res.Body.String(), "}\n]\n"))

	var rows []map[string]any
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &rows))
	require.Len(t, rows, 1)
	require.Equal(t, map[string]any{"type": "get-secrets", "class": "data-access", "metadata": map[string]any{"environment": "dev"}}, rows[0]["event"])
	require.Equal(t, map[string]any{"type": "user", "metadata": map[string]any{"userId": "u1"}}, rows[0]["actor"])

	require.Len(t, f.recorder.inputs, 1)
	require.Equal(t, auditlog.EventTypeExportAuditLogs, f.recorder.inputs[0].Event.Type)
	metadata, ok := f.recorder.inputs[0].Event.Metadata.(auditlog.ExportAuditLogsEventMetadata)
	require.True(t, ok)
	require.Equal(t, "json", metadata.Format)
	require.Equal(t, 1, metadata.ExportedCount)
	require.True(t, metadata.Completed)
	require.False(t, metadata.Truncated)
	require.NotNil(t, metadata.Filters)
	require.Equal(t, "user", *metadata.Filters.ActorType)
	require.Nil(t, metadata.Filters.ActorID)
}

func TestExportOrganizationAuditLogs_NoMatchesIsAnEmptyFileWithoutFilters(t *testing.T) {
	f := newFixture(t)

	res := f.download(t, "/api/v1/organization/audit-logs/export")
	require.Equal(t, http.StatusOK, res.Code)
	require.Equal(t, "[]\n", res.Body.String())
	require.Equal(t, "0", res.Header().Get("X-Audit-Log-Export-Count"))
	metadata, ok := f.recorder.inputs[0].Event.Metadata.(auditlog.ExportAuditLogsEventMetadata)
	require.True(t, ok)
	require.Nil(t, metadata.Filters)

	res = f.download(t, "/api/v1/organization/audit-logs/export?format=csv")
	require.Equal(t, "text/csv; charset=utf-8", res.Header().Get("Content-Type"))
	require.Equal(t, "id,createdAt,orgId,projectId,projectName,eventType,eventClass,actorType,actorId,actorName,ipAddress,userAgentType,userAgent,eventMetadata,actorMetadata\n", res.Body.String())
}

func TestExportOrganizationAuditLogs_CSVQuotesCellsAndDefusesFormulas(t *testing.T) {
	f := newFixture(t)
	createdAt := time.Now().UTC().Add(-time.Minute).Truncate(time.Millisecond)
	id := uuid.NewString()
	require.NoError(t, f.logs.InsertBatch(context.Background(), []*models.Log{{
		ID: id, OrgID: f.actor.OrgID.String(), ProjectID: "p1", ProjectName: "=cmd()", Actor: "user",
		ActorMetadata: map[string]any{"userId": "u1", "email": "a@example.com"}, EventType: string(auditlog.EventTypeGetSecrets),
		EventMetadata: map[string]any{"environment": "dev"}, CreatedAt: createdAt, ExpiresAt: createdAt.AddDate(0, 1, 0),
		IPAddress: "1.2.3.4", UserAgent: `a "quoted", agent`, UserAgentType: "cli",
	}}))

	res := f.download(t, "/api/v1/organization/audit-logs/export?format=csv")
	require.Equal(t, http.StatusOK, res.Code, res.Body.String())
	lines := strings.Split(strings.TrimSuffix(res.Body.String(), "\n"), "\n")
	require.Len(t, lines, 2)
	require.Equal(t, strings.Join([]string{
		id, createdAt.Format("2006-01-02T15:04:05.000Z"), f.actor.OrgID.String(), "p1", "'=cmd()", "get-secrets", "data-access",
		"user", "u1", "a@example.com", "1.2.3.4", "cli", `"a ""quoted"", agent"`,
		`"{""environment"":""dev""}"`, `"{""email"":""a@example.com"",""userId"":""u1""}"`,
	}, ","), lines[1])
}

func TestExportOrganizationAuditLogs_RejectsUnsafeFiltersAndRecordsNothing(t *testing.T) {
	f := newFixture(t)
	f.seed(t, "p1")
	for url, message := range map[string]string{
		"?format=xml":                           "Invalid enum value. Expected 'json' | 'csv', received 'xml'",
		"?environment=dev":                      "projectId is required when filtering by environment",
		"?actor=a%E2%80%AEb":                    "Value cannot contain control, escape, bidirectional or zero-width characters",
		"?eventMetadata=bad-key%3Dvalue":        "Event metadata keys may only contain letters, numbers, and underscores",
		"?projectId=" + strings.Repeat("p", 37): "String must contain at most 36 character(s)",
	} {
		status, body := f.get(t, "/api/v1/organization/audit-logs/export"+url)
		require.Equal(t, http.StatusUnprocessableEntity, status, url)
		require.Contains(t, body["message"].([]any)[0].(map[string]any)["message"], message, url) //nolint:errcheck,forcetypeassert // test
	}
	require.Empty(t, f.recorder.inputs)
}

func TestPostgresStorageStatus_ReportsTheInstanceSettingsAndRowCount(t *testing.T) {
	f := newFixture(t)
	f.seed(t, "p1")
	status, body := f.get(t, "/api/v1/organization/audit-logs/postgres-storage-status")
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, map[string]any{
		"clickHouseConfigured": false, "auditLogGenerationDisabled": true, "auditLogStorageDisabled": false, "auditLogRowCount": float64(1),
	}, body)
}
