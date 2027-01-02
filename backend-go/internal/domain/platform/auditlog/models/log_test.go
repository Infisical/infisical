package models

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const entryJSON = `{"id":"id-1","orgId":"org-1","projectId":"p","projectName":"Project",
	"actor":{"type":"user","metadata":{"userId":"u","email":"a@b.c"}},
	"event":{"type":"get-secret","metadata":{"secretKey":"A"}},
	"ipAddress":"1.1.1.1","userAgent":"cli","userAgentType":"cli",
	"createdAt":"2026-01-02T03:04:05.678Z","expiresAt":"2026-02-02T03:04:05.678Z"}`

func TestLogFromBufferedEntry(t *testing.T) {
	log, err := LogFromBufferedEntry(entryJSON, BackendPostgres)
	require.NoError(t, err)
	require.Equal(t, "id-1", log.ID)
	require.Equal(t, "user", log.Actor)
	require.Equal(t, map[string]any{"userId": "u", "email": "a@b.c"}, log.ActorMetadata)
	require.Equal(t, "get-secret", log.EventType)
	require.Equal(t, map[string]any{"secretKey": "A"}, log.EventMetadata)
	require.Equal(t, "Project", log.ProjectName)
	require.Equal(t, log.CreatedAt, log.UpdatedAt)
	require.Equal(t, 2026, log.ExpiresAt.Year())

	log, err = LogFromBufferedEntry(entryJSON, BackendClickHouse)
	require.NoError(t, err)
	require.Empty(t, log.ProjectName, "ClickHouse has no project name column")
}

func TestLogFromBufferedEntry_RejectsUnstorable(t *testing.T) {
	for name, data := range map[string]string{
		"not json":       `{"id":`,
		"no org":         strings.Replace(entryJSON, `"orgId":"org-1",`, ``, 1),
		"no expiry":      strings.Replace(entryJSON, `,"expiresAt":"2026-02-02T03:04:05.678Z"`, ``, 1),
		"bad created at": strings.Replace(entryJSON, `2026-01-02T03:04:05.678Z`, `yesterday`, 1),
	} {
		_, err := LogFromBufferedEntry(data, BackendPostgres)
		require.ErrorIs(t, err, ErrUnstorableEntry, name)
	}
}

func TestLogFromBufferedEntry_BoundsRow(t *testing.T) {
	long := strings.Repeat("é", 300)
	data := strings.Replace(entryJSON, `"userAgent":"cli"`, `"userAgent":"`+long+`\u001b[31m"`, 1)
	data = strings.Replace(data, `{"secretKey":"A"}`, `["a","b"]`, 1)

	log, err := LogFromBufferedEntry(data, BackendPostgres)
	require.NoError(t, err)
	require.Equal(t, 255, len([]rune(log.UserAgent)))
	require.Equal(t, map[string]any{"data": []any{"a", "b"}}, log.EventMetadata)

	log, err = LogFromBufferedEntry(data, BackendClickHouse)
	require.NoError(t, err)
	require.Equal(t, long, log.UserAgent, "only Postgres columns are cut; the escape sequence is stripped for both")
}

func TestSanitizeText_StripsControlCharacters(t *testing.T) {
	require.Equal(t, "a\tb\nc", SanitizeText("a\tb\nc"))
	require.Equal(t, "red", SanitizeText("\x1b[31mred\x1b[0m"))
	require.Equal(t, "ab", SanitizeText("a\x00\u202eb"))
}
