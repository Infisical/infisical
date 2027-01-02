// Package auditlog is how every domain writes audit logs.
// Spec: backend/src/domains/platform/audit-log-core and backend/src/ee/services/audit-log.
//
// Recording appends one JSON entry to a Redis stream and returns; the audit log storage domain
// (internal/domain/platform/auditlog) drains that stream into Postgres or ClickHouse and feeds log
// streams. Pods of the TypeScript backend append to and drain the same stream during a rolling
// deploy, so the stream key, the lock key and the entry's JSON are frozen.
//
// The event vocabulary (event_type_gen.go, event_class_gen.go, catalog_gen.go) is generated from the
// TypeScript catalog by the scripts in gen/. An event's metadata is the catalog struct named after
// it, for example Event{Type: EventTypeGetSecret, Metadata: GetSecretEventMetadata{...}}.
package auditlog

// Event is what happened: a type from the catalog and that type's metadata struct.
type Event struct {
	Type     EventType `json:"type"`
	Metadata any       `json:"metadata"`
}

// SensitiveValue replaces encrypted values in event metadata.
const SensitiveValue = "*****"
