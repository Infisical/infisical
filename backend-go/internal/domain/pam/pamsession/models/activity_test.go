package models_test

import (
	"encoding/base64"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
)

const activityTimestamp = "2026-05-01T10:00:00.000Z"

var activityNow = time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)

func activitySession(mut func(*models.Record)) *models.Session {
	accountID := uuid.MustParse("7f0bb7f5-0c62-4b63-9d1d-0b8f9d3cf7a1")
	userID := uuid.MustParse("3bbf9e4a-5d4a-4f7e-9a07-5d9b0c1b8a11")
	folder := "prod"
	host := "db.internal"
	rec := models.Record{
		ID: uuid.MustParse("c2b5e0b4-74a4-4a3e-8d5a-1a6f0f0d2e33"), ProjectID: "project-1", AccountID: &accountID,
		AccountName: "ops", AccountType: "ssh", FolderName: &folder, SelectedHost: &host, UserID: &userID,
		ActorName: "Jane Doe", ActorEmail: "jane@example.com", ActorIP: "10.0.0.1", ActorUserAgent: "cli",
	}
	if mut != nil {
		mut(&rec)
	}
	return models.Restore(rec)
}

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func terminal(kind, text string, extra map[string]any) map[string]any {
	event := map[string]any{"timestamp": activityTimestamp, "eventType": kind, "channelType": "terminal", "data": b64(text)}
	for k, v := range extra {
		if v == nil {
			delete(event, k)
		} else {
			event[k] = v
		}
	}
	return event
}

func build(events []any, chunkIndex int) []map[string]any {
	chunk := models.ActivityChunk{Session: activitySession(nil), OrgID: uuid.MustParse("0b8a6c38-0b0e-4f7d-8d3c-2a9a9d1f1e01"), ChunkIndex: chunkIndex}
	var out []map[string]any
	for _, e := range models.ActivityFromRecording(chunk, events, activityNow) {
		out = append(out, e.ForStream(true))
	}
	return out
}

func meta(e map[string]any) map[string]any { return e["eventMetadata"].(map[string]any) }

func TestActivityMirrorsAuditLogRows(t *testing.T) {
	events := build([]any{terminal("input", "$ ls -la /etc", map[string]any{"channelType": "exec"})}, 0)
	if len(events) != 1 {
		t.Fatalf("events = %d", len(events))
	}
	e := events[0]
	if e["eventType"] != "pam-session-activity-command" || e["createdAt"] != activityTimestamp || e["actor"] != "user" ||
		e["ipAddress"] != "10.0.0.1" || e["projectId"] != "project-1" {
		t.Fatalf("event = %v", e)
	}
	m := meta(e)
	if m["command"] != "ls -la /etc" || m["channel"] != "exec" || m["host"] != "db.internal" || m["folderName"] != "prod" {
		t.Fatalf("metadata = %v", m)
	}
	actor := e["actorMetadata"].(map[string]any)
	if actor["username"] != "jane@example.com" || actor["email"] != "jane@example.com" {
		t.Fatalf("actor = %v", actor)
	}
}

func TestActivityIdentityActor(t *testing.T) {
	deleted := models.ActivityChunk{Session: activitySession(func(r *models.Record) { r.UserID = nil; r.ActorEmail = "" })}
	e := models.SkippedActivity(deleted, models.SkipExportFailed, 0, activityNow).ForStream(true)
	if e["actor"] != "identity" || e["actorMetadata"].(map[string]any)["identityId"] != nil {
		t.Fatalf("event = %v", e)
	}
	if _, ok := meta(e)["skippedEvents"]; ok || meta(e)["reason"] != "export-failed" {
		t.Fatalf("metadata = %v", meta(e))
	}
}

func TestActivityNeverSendsUnechoedInput(t *testing.T) {
	events := build([]any{
		terminal("input", "hunter2", nil),
		terminal("input", "DB_PASSWORD=s3cret", map[string]any{"channelType": "exec"}),
		terminal("input", "Authorization: Basic dXNlcjpwYXNz", map[string]any{"channelType": nil}),
	}, 0)
	if len(events) != 0 {
		t.Fatalf("events = %v", events)
	}
}

func TestActivityGroupsOutputAroundCommands(t *testing.T) {
	events := build([]any{
		terminal("output", "Welcome to prod", nil),
		terminal("output", "Last login: today", nil),
		terminal("output", "jane@prod:~$ whoami", map[string]any{"command": "whoami"}),
		terminal("output", "jane", nil),
	}, 0)
	if len(events) != 3 || meta(events[0])["output"] != "Welcome to prod\nLast login: today" ||
		meta(events[1])["command"] != "whoami" || meta(events[2])["output"] != "jane" {
		t.Fatalf("events = %v", events)
	}
}

func TestActivityMarksBlocked(t *testing.T) {
	events := build([]any{
		terminal("input", "$ rm -rf /\n[BLOCKED] Command not permitted", map[string]any{"channelType": "exec", "blocked": true}),
		terminal("output", "jane@prod:~$ rm -rf /", map[string]any{"command": "rm -rf /"}),
		terminal("output", "[BLOCKED] Command not permitted", map[string]any{"blocked": true}),
		map[string]any{"timestamp": activityTimestamp, "input": "DROP TABLE users", "output": "BLOCKED: matches DROP"},
	}, 0)
	if len(events) != 3 || meta(events[0])["command"] != "rm -rf /" {
		t.Fatalf("events = %v", events)
	}
	for _, e := range events {
		if meta(e)["blocked"] != true {
			t.Fatalf("not blocked: %v", e)
		}
	}
}

func TestActivityBlockOnlyFromGatewayFlag(t *testing.T) {
	events := build([]any{
		terminal("input", "$ id\n[BLOCKED] Command not permitted", map[string]any{"channelType": "exec"}),
		terminal("output", "[BLOCKED] Command not permitted", nil),
		terminal("input", "$ bash", map[string]any{"channelType": "exec"}),
		terminal("output", "[BLOCKED] Command not permitted", map[string]any{"channelType": "exec", "blocked": true}),
	}, 0)
	if len(events) != 4 || meta(events[0])["command"] != "id\n[BLOCKED] Command not permitted" {
		t.Fatalf("events = %v", events)
	}
	for _, e := range events {
		if _, ok := meta(e)["blocked"]; ok {
			t.Fatalf("blocked: %v", e)
		}
	}
}

func TestActivityHTTPAndStreamOutput(t *testing.T) {
	events := build([]any{
		map[string]any{"timestamp": activityTimestamp, "eventType": "request", "requestId": "r1", "method": "DELETE", "url": "/api/v1/pods/web", "body": b64("{}")},
		map[string]any{"timestamp": activityTimestamp, "eventType": "response", "requestId": "r1", "status": "200 OK", "body": b64(`{"kind":"Pod"}`)},
	}, 0)
	if events[0]["eventType"] != "pam-session-activity-request" || meta(events[0])["url"] != "/api/v1/pods/web" ||
		meta(events[1])["body"] != `{"kind":"Pod"}` || meta(events[1])["status"] != "200 OK" {
		t.Fatalf("events = %v", events)
	}
	chunk := models.ActivityChunk{Session: activitySession(nil)}
	built := models.ActivityFromRecording(chunk, []any{
		map[string]any{"timestamp": activityTimestamp, "eventType": "request", "requestId": "r1", "body": b64("{}")},
		map[string]any{"timestamp": activityTimestamp, "eventType": "response", "requestId": "r1"},
	}, activityNow)
	if _, ok := meta(built[0].ForStream(false))["body"]; ok {
		t.Fatal("body sent to a stream without output")
	}
	if _, ok := meta(built[0].ForStream(true))["body"]; !ok {
		t.Fatal("body stripped from the stored event")
	}
	if built[1].ForStream(false) != nil {
		t.Fatal("response sent to a stream without output")
	}
}

func TestActivityLimits(t *testing.T) {
	long := build([]any{map[string]any{"timestamp": activityTimestamp, "input": "SELECT 1", "output": strings.Repeat("x", 70_000)}}, 0)
	out := meta(long[0])["output"].(string)
	if !strings.HasSuffix(out, " [truncated]") || len(out) != 16*1024+len(" [truncated]") {
		t.Fatalf("output length %d", len(out))
	}
	many := make([]any, 50_001)
	for i := range many {
		many[i] = map[string]any{"timestamp": activityTimestamp, "input": "SELECT 1"}
	}
	events := build(many, 0)
	if len(events) != 50_001 || events[50_000]["eventType"] != "pam-session-activity-skipped" ||
		meta(events[50_000])["reason"] != "too-many-events" || meta(events[50_000])["skippedEvents"] != 1 {
		t.Fatalf("last = %v", events[len(events)-1])
	}
}

func TestActivityIDsAreDeterministicPerChunk(t *testing.T) {
	events := []any{map[string]any{"timestamp": activityTimestamp, "input": "SELECT 1"}}
	if build(events, 3)[0]["id"] != build(events, 3)[0]["id"] || build(events, 3)[0]["id"] == build(events, 4)[0]["id"] {
		t.Fatal("ids are not deterministic per chunk")
	}
}
