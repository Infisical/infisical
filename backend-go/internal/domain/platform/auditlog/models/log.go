// Package models holds a stored audit log and the filters it is read with.
// Spec: backend/src/domains/platform/audit-log-storage/ee (services/audit-log-ingestion/to-row.ts, models/).
//
// Log is a plain struct with exported fields: once stored a log never changes, so there is no
// state to protect. Its one rule is how a buffered entry becomes a log (LogFromBufferedEntry),
// which is where everything a request controls is cut down to what storage and every consumer
// can take.
package models

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Backend is where logs are stored.
type Backend string

const (
	BackendPostgres   Backend = "postgres"
	BackendClickHouse Backend = "clickhouse"
)

// Log is one stored audit log. Empty strings are unset fields.
type Log struct {
	ID            string
	OrgID         string
	ProjectID     string
	ProjectName   string
	Actor         string
	ActorMetadata map[string]any
	EventType     string
	EventMetadata map[string]any
	IPAddress     string
	UserAgent     string
	UserAgentType string
	CreatedAt     time.Time
	UpdatedAt     time.Time
	ExpiresAt     time.Time
}

// ErrUnstorableEntry marks a buffered entry that can never be stored; the drain skips it.
var ErrUnstorableEntry = errors.New("unstorable audit log buffer entry")

type bufferedEntry struct {
	ID          string `json:"id"`
	OrgID       string `json:"orgId"`
	ProjectID   string `json:"projectId"`
	ProjectName string `json:"projectName"`
	Actor       struct {
		Type     string `json:"type"`
		Metadata any    `json:"metadata"`
	} `json:"actor"`
	Event struct {
		Type     string `json:"type"`
		Metadata any    `json:"metadata"`
	} `json:"event"`
	IPAddress     string `json:"ipAddress"`
	UserAgent     string `json:"userAgent"`
	UserAgentType string `json:"userAgentType"`
	CreatedAt     string `json:"createdAt"`
	ExpiresAt     string `json:"expiresAt"`
}

// LogFromBufferedEntry turns one entry of the recording buffer into the log to store. It returns
// ErrUnstorableEntry for an entry that is not an entry at all or lacks its organization or expiry
// (written by a pod from before both were resolved when recording).
func LogFromBufferedEntry(data string, backend Backend) (*Log, error) {
	var entry bufferedEntry
	if err := json.Unmarshal([]byte(data), &entry); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnstorableEntry, err)
	}
	if entry.OrgID == "" || entry.ExpiresAt == "" {
		return nil, fmt.Errorf("%w: missing resolved metadata [event=%s] [orgId=%s]", ErrUnstorableEntry, entry.Event.Type, entry.OrgID)
	}
	createdAt, err := time.Parse(time.RFC3339Nano, entry.CreatedAt)
	if err != nil {
		return nil, fmt.Errorf("%w: createdAt: %w", ErrUnstorableEntry, err)
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, entry.ExpiresAt)
	if err != nil {
		return nil, fmt.Errorf("%w: expiresAt: %w", ErrUnstorableEntry, err)
	}
	// Sanitized before cutting, so the characters that strips do not count toward the width.
	text := func(value string) string {
		value = SanitizeText(value)
		if backend == BackendPostgres {
			value = fitTextColumn(value)
		}
		return value
	}
	log := &Log{
		ID:            entry.ID,
		OrgID:         entry.OrgID,
		ProjectID:     text(entry.ProjectID),
		Actor:         entry.Actor.Type,
		ActorMetadata: metadataObject(entry.Actor.Metadata),
		EventType:     entry.Event.Type,
		EventMetadata: metadataObject(entry.Event.Metadata),
		IPAddress:     text(entry.IPAddress),
		UserAgent:     text(entry.UserAgent),
		UserAgentType: entry.UserAgentType,
		CreatedAt:     createdAt,
		UpdatedAt:     createdAt,
		ExpiresAt:     expiresAt,
	}
	// ClickHouse has no projectName column.
	if backend == BackendPostgres {
		log.ProjectName = text(entry.ProjectName)
	}
	return log, nil
}

// metadataObject makes stored metadata always an object: an array is wrapped under "data" and
// anything else becomes empty.
func metadataObject(metadata any) map[string]any {
	switch m := metadata.(type) {
	case map[string]any:
		return sanitizeObject(m, 0)
	case []any:
		return sanitizeObject(map[string]any{"data": m}, 0)
	default:
		return map[string]any{}
	}
}
