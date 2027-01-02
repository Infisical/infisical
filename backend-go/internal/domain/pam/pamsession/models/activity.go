package models

import (
	"fmt"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/validate"
)

// TODO(port): pam-core. PamSessionActivityEvent belongs to the PAM domain model; it lives here until
// that unit ports it, since session activity export is its only user.

type ActivityEventType string

const (
	ActivityCommand  ActivityEventType = "pam-session-activity-command"
	ActivityQuery    ActivityEventType = "pam-session-activity-query"
	ActivityRequest  ActivityEventType = "pam-session-activity-request"
	ActivityOutput   ActivityEventType = "pam-session-activity-output"
	ActivityResponse ActivityEventType = "pam-session-activity-response"
	ActivitySkipped  ActivityEventType = "pam-session-activity-skipped"
)

type ActivitySkipReason string

const (
	SkipChunkTooLarge ActivitySkipReason = "chunk-too-large"
	SkipTooManyEvents ActivitySkipReason = "too-many-events"
	SkipExportFailed  ActivitySkipReason = "export-failed"
)

// Windows sessions record RDP frames, which hold no commands, and they are the largest chunks.
func HasNoActivity(accountType string) bool {
	return accountType == "windows" || accountType == "windows-ad"
}

// Deterministic, so re-exporting a chunk produces ids the outbox already holds.
var activityIDNamespace = uuid.MustParse("587472a7-81a3-436d-8bf2-0017552f67a4")

const (
	maxActivityEventsPerChunk = 50_000
	// Small enough that a full outbox claim of these rows is delivered well inside the stale-claim window.
	maxActivityInputChars  = 16 * 1024
	maxActivityOutputChars = 16 * 1024
	truncatedSuffix        = " [truncated]"

	// Strings the gateway writes into recordings.
	execPromptPrefix       = "$ "
	execBlockedSuffix      = "\n[BLOCKED] Command not permitted"
	blockedStatementPrefix = "BLOCKED: "
)

// ActivityEvent is what a PAM session did, as log streams receive it. It wraps the whole record
// because the record is the stream payload SIEMs parse: its ids and field names are frozen.
type ActivityEvent struct {
	id     uuid.UUID
	record map[string]any
}

func (e *ActivityEvent) ID() uuid.UUID { return e.id }

// ForStream is what a stream receives of the event, or nil for nothing. Results and bodies go only
// to streams that include output.
func (e *ActivityEvent) ForStream(includeOutput bool) map[string]any {
	if includeOutput {
		return e.record
	}
	eventType, _ := e.record["eventType"].(string)
	if eventType == string(ActivityOutput) || eventType == string(ActivityResponse) {
		return nil
	}
	metadata, _ := e.record["eventMetadata"].(map[string]any)
	_, hasOutput := metadata["output"]
	_, hasBody := metadata["body"]
	if !hasOutput && !hasBody {
		return e.record
	}
	stripped := make(map[string]any, len(metadata))
	for k, v := range metadata {
		if k != "output" && k != "body" {
			stripped[k] = v
		}
	}
	record := make(map[string]any, len(e.record))
	for k, v := range e.record {
		record[k] = v
	}
	record["eventMetadata"] = stripped
	return record
}

// ActivityChunk is one chunk of a session's recording.
type ActivityChunk struct {
	Session    *Session
	OrgID      uuid.UUID
	ChunkIndex int
}

// SkippedActivity lets a SIEM see a gap instead of silently missing events. skippedEvents is
// reported only when positive.
func SkippedActivity(c ActivityChunk, reason ActivitySkipReason, skippedEvents int, now time.Time) *ActivityEvent {
	metadata := c.sessionMetadata()
	metadata["chunkIndex"] = c.ChunkIndex
	metadata["reason"] = string(reason)
	if skippedEvents > 0 {
		metadata["skippedEvents"] = skippedEvents
	}
	return c.event(fmt.Sprintf("skipped-%s", reason), isoTime(now), ActivitySkipped, metadata)
}

// ActivityFromRecording is the activity in one chunk, as the gateway recorded it. events are the
// decoded JSON values of the chunk.
func ActivityFromRecording(c ActivityChunk, events []any, now time.Time) []*ActivityEvent {
	type draft struct {
		createdAt string
		eventType ActivityEventType
		metadata  map[string]any
	}
	var activity []*draft
	// A terminal renders one output event per line, so consecutive lines are sent as one event.
	type pendingOutput struct {
		createdAt string
		channel   string
		lines     []string
		chars     int
	}
	var output *pendingOutput

	flushOutput := func() {
		if output == nil {
			return
		}
		metadata := c.sessionMetadata()
		putOptional(metadata, "channel", output.channel)
		metadata["output"] = truncate(strings.Join(output.lines, "\n"), maxActivityOutputChars)
		activity = append(activity, &draft{createdAt: output.createdAt, eventType: ActivityOutput, metadata: metadata})
		output = nil
	}
	push := func(createdAt string, eventType ActivityEventType, fields map[string]any) {
		flushOutput()
		metadata := c.sessionMetadata()
		for k, v := range fields {
			metadata[k] = v
		}
		activity = append(activity, &draft{createdAt: createdAt, eventType: eventType, metadata: metadata})
	}

	for _, raw := range events[:min(len(events), maxActivityEventsPerChunk)] {
		event, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		createdAt := isoTimestamp(event["timestamp"], now)
		kind, hasKind := event["eventType"]
		switch {
		case isString(event["input"]) && !hasKind:
			fields := map[string]any{"query": truncate(event["input"].(string), maxActivityInputChars)}
			if result := optionalString(event["output"]); result != "" {
				if strings.HasPrefix(result, blockedStatementPrefix) {
					fields["blocked"] = true
				}
				fields["output"] = truncate(result, maxActivityOutputChars)
			}
			push(createdAt, ActivityQuery, fields)
		case kind == "request" || kind == "response":
			fields := map[string]any{}
			putOptional(fields, "requestId", optionalString(event["requestId"]))
			eventType := ActivityResponse
			if kind == "request" {
				eventType = ActivityRequest
				putOptional(fields, "method", optionalString(event["method"]))
				if url := optionalString(event["url"]); url != "" {
					fields["url"] = truncate(url, maxActivityInputChars)
				}
			} else {
				putOptional(fields, "status", optionalString(event["status"]))
			}
			if body := decodeBytes(event["body"]); body != "" {
				fields["body"] = truncate(body, maxActivityOutputChars)
			}
			push(createdAt, eventType, fields)
		case (kind == "input" || kind == "output") && event["channelType"] != "rdp":
			channel := optionalString(event["channelType"])
			if command, blocked, ok := terminalCommand(event, channel); ok {
				fields := map[string]any{"command": truncate(command, maxActivityInputChars)}
				putOptional(fields, "channel", channel)
				if blocked {
					fields["blocked"] = true
				}
				push(createdAt, ActivityCommand, fields)
				continue
			}
			if kind != "output" {
				continue
			}
			line := decodeBytes(event["data"])
			// On an exec channel the notice is about a line of input, which isn't streamed.
			if event["blocked"] == true && channel != "exec" && output == nil && len(activity) > 0 &&
				activity[len(activity)-1].eventType == ActivityCommand {
				activity[len(activity)-1].metadata["blocked"] = true
				continue
			}
			lineChars := jsLength(line)
			if output != nil && (output.channel != channel || output.chars+lineChars > maxActivityOutputChars) {
				flushOutput()
			}
			if output == nil {
				output = &pendingOutput{createdAt: createdAt, channel: channel}
			}
			output.lines = append(output.lines, line)
			output.chars += lineChars + 1
		}
	}
	flushOutput()

	built := make([]*ActivityEvent, 0, len(activity)+1)
	for i, d := range activity {
		built = append(built, c.event(fmt.Sprint(i), d.createdAt, d.eventType, d.metadata))
	}
	if len(events) > maxActivityEventsPerChunk {
		built = append(built, SkippedActivity(c, SkipTooManyEvents, len(events)-maxActivityEventsPerChunk, now))
	}
	return built
}

func (c ActivityChunk) event(position, createdAt string, eventType ActivityEventType, metadata map[string]any) *ActivityEvent {
	id := uuid.NewSHA1(activityIDNamespace, []byte(fmt.Sprintf("%s|%d|%s", c.Session.ID(), c.ChunkIndex, position)))
	record := c.eventBase()
	record["id"] = id.String()
	record["createdAt"] = createdAt
	record["eventType"] = string(eventType)
	record["eventMetadata"] = metadata
	sanitized, _ := validate.SanitizeLogPayload(record).(map[string]any)
	return &ActivityEvent{id: id, record: sanitized}
}

// eventBase mirrors audit log rows so a SIEM's audit log rules also parse these. Identities have
// no email, which marks a deleted identity whose id was nulled.
func (c ActivityChunk) eventBase() map[string]any {
	rec := c.Session.Record()
	base := map[string]any{
		"orgId":     c.OrgID.String(),
		"projectId": rec.ProjectID,
		"ipAddress": nullIfEmpty(rec.ActorIP),
		"userAgent": nullIfEmpty(rec.ActorUserAgent),
	}
	if rec.IdentityID != nil || (rec.UserID == nil && rec.ActorEmail == "") {
		base["actor"] = "identity"
		base["actorMetadata"] = map[string]any{"identityId": uuidOrNil(rec.IdentityID), "name": rec.ActorName}
		return base
	}
	username := rec.ActorEmail
	if username == "" {
		username = rec.ActorName
	}
	base["actor"] = "user"
	base["actorMetadata"] = map[string]any{"userId": uuidOrNil(rec.UserID), "email": nullIfEmpty(rec.ActorEmail), "username": username}
	return base
}

func (c ActivityChunk) sessionMetadata() map[string]any {
	rec := c.Session.Record()
	metadata := map[string]any{
		"sessionId":   rec.ID.String(),
		"accountId":   uuidOrNil(rec.AccountID),
		"accountName": rec.AccountName,
		"accountType": rec.AccountType,
		"folderName":  nil,
		"host":        nil,
	}
	if rec.FolderName != nil {
		metadata["folderName"] = *rec.FolderName
	}
	if rec.SelectedHost != nil {
		metadata["host"] = *rec.SelectedHost
	}
	return metadata
}

// terminalCommand finds the command in a terminal event. Other input is stdin, forwarded traffic
// or unechoed typing such as passwords, so it is never streamed.
func terminalCommand(event map[string]any, channel string) (command string, blocked, ok bool) {
	if event["eventType"] == "output" {
		command = optionalString(event["command"])
		return command, false, command != ""
	}
	text := decodeBytes(event["data"])
	if channel == "sftp" {
		return text, false, text != ""
	}
	if channel != "exec" || !strings.HasPrefix(text, execPromptPrefix) {
		return "", false, false
	}
	command = strings.TrimPrefix(text, execPromptPrefix)
	// A command's own text can end with the notice, so only the gateway's flag marks it blocked.
	if event["blocked"] == true && strings.HasSuffix(command, execBlockedSuffix) {
		return strings.TrimSuffix(command, execBlockedSuffix), true, true
	}
	return command, false, true
}

func isString(v any) bool { _, ok := v.(string); return ok }

func optionalString(v any) string {
	s, _ := v.(string)
	return s
}

func putOptional(m map[string]any, key, value string) {
	if value != "" {
		m[key] = value
	}
}

// decodeBytes reads a byte field the gateway JSON-encodes as base64.
func decodeBytes(v any) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return strings.ToValidUTF8(string(DecodeLenientBase64(s)), "\uFFFD")
}

// jsLength and truncate count UTF-16 code units, as the JS string length does.
func jsLength(s string) int { return len(utf16.Encode([]rune(s))) }

func truncate(s string, maxChars int) string {
	units := utf16.Encode([]rune(s))
	if len(units) <= maxChars {
		return s
	}
	return string(utf16.Decode(units[:maxChars])) + truncatedSuffix
}

func isoTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func isoTimestamp(v any, now time.Time) string {
	if s, ok := v.(string); ok {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return isoTime(t)
		}
	}
	return isoTime(now)
}

func nullIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func uuidOrNil(id *uuid.UUID) any {
	if id == nil {
		return nil
	}
	return id.String()
}
