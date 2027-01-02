// Package models holds the value types of secret read activity: who last read a secret or
// folder, and the window those reads are kept for.
//
// A read is recorded in two steps. The request path appends a StreamEntry to a Redis stream,
// at most once per reader, scope and UTC day; a cron job resolves the entries to folders and
// secrets and upserts one LastRead row per reader, object and month into the month-partitioned
// secret_read_activity table. Partitions are dropped once they leave the window, never deleted
// from.
package models

import (
	"strings"
	"time"
)

// WindowDays is how far back reads are kept and judged.
const WindowDays = 30

// ObjectType is what a read is recorded against. A bulk read that returned whole folders is
// recorded against them; anything narrower, and every single read, against the secrets it
// returned, as unexpanded when their references were not resolved.
type ObjectType string

const (
	ObjectFolder           ObjectType = "folder"
	ObjectSecret           ObjectType = "secret"
	ObjectSecretUnexpanded ObjectType = "secret-unexpanded"
)

// ReaderType is the kind of actor whose reads are tracked.
type ReaderType string

const (
	ReaderUser     ReaderType = "user"
	ReaderIdentity ReaderType = "identity"
)

// ParseReaderType reports whether reads by actorType are tracked.
func ParseReaderType(actorType string) (ReaderType, bool) {
	switch ReaderType(actorType) {
	case ReaderUser, ReaderIdentity:
		return ReaderType(actorType), true
	default:
		return "", false
	}
}

// LastRead is a reader's latest read of an object.
type LastRead struct {
	ObjectID   string
	ObjectType ObjectType
	ActorID    string
	ActorType  ReaderType
	LastReadAt time.Time
}

// Key identifies the row a read updates within a month.
func (r LastRead) Key() string {
	return r.ObjectID + ":" + r.ActorID + ":" + string(r.ObjectType)
}

// LatestPerKey keeps the latest read for each object, reader and type. Postgres refuses an
// upsert that touches the same row twice in one statement.
func LatestPerKey(reads []LastRead) []LastRead {
	index := map[string]int{}
	var latest []LastRead
	for _, read := range reads {
		i, ok := index[read.Key()]
		if !ok {
			index[read.Key()] = len(latest)
			latest = append(latest, read)
			continue
		}
		if read.LastReadAt.After(latest[i].LastReadAt) {
			latest[i] = read
		}
	}
	return latest
}

// MonthStart is the first instant of the UTC month offset months from t's.
func MonthStart(t time.Time, offset int) time.Time {
	t = t.UTC()
	return time.Date(t.Year(), t.Month()+time.Month(offset), 1, 0, 0, 0, 0, time.UTC)
}

// WindowStart is the oldest read that still counts at now.
func WindowStart(now time.Time) time.Time {
	return now.Add(-WindowDays * 24 * time.Hour)
}

// NormalizeSecretPath prefixes the path with a slash and drops a trailing one, so "/", "a/"
// and "/a" compare as stored folder paths do.
func NormalizeSecretPath(secretPath string) string {
	if !strings.HasPrefix(secretPath, "/") {
		secretPath = "/" + secretPath
	}
	if len(secretPath) > 1 {
		secretPath = strings.TrimSuffix(secretPath, "/")
	}
	return secretPath
}

// LocationKey identifies a folder by its environment and path.
func LocationKey(environment, secretPath string) string {
	return environment + ":" + NormalizeSecretPath(secretPath)
}

// StreamEntry is what the request path appends to the stream. The JSON field names are shared
// with the TypeScript backend, which may consume entries written by this one during a rollout.
type StreamEntry struct {
	ActorType          ReaderType `json:"actorType"`
	ActorID            string     `json:"actorId"`
	ProjectID          string     `json:"projectId"`
	ReadAt             string     `json:"readAt"`
	Environment        *string    `json:"environment,omitempty"`
	SecretPath         *string    `json:"secretPath,omitempty"`
	Recursive          *bool      `json:"recursive,omitempty"`
	SecretIDs          []string   `json:"secretIds,omitempty"`
	ReferencesExpanded *bool      `json:"referencesExpanded,omitempty"`
}
