// Package models holds the transactional outbox's types and rules.
// Spec: backend/src/domains/platform/events/ce/models.
//
// An event is written as one outbox entry per subscribing consumer, in the
// transaction of the write it describes, and each entry is then delivered at
// least once. Three concepts carry the rules:
//
//   - Event: a validated event about to be written (name format, payload size).
//   - Entry: one consumer's delivery of one event. It owns retry state: what a
//     result does to it, when it has failed for good, how long it backs off.
//   - Claim: the entries one worker holds, fenced by a lock token.
//
// A Definition names an event type by the CloudEvents convention. Unlike the TS
// backend it carries no data schema: a consumer checks the payload itself
// (service.Consumer.ValidateData), since that is the only reader of the schema.
package models

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

// MaxPayloadBytes caps an event's data: the outbox carries identifiers, not documents.
const MaxPayloadBytes = 16 * 1024

const maxEventTypeLength = 255

var (
	eventTypePattern = regexp.MustCompile(`^[a-z0-9]+(?:[._-][a-z0-9]+)*$`)
	segmentPattern   = regexp.MustCompile(`^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`)
)

// RejectionReason says why an emit was refused.
type RejectionReason string

const (
	RejectionInvalidEvent RejectionReason = "invalid_event"
	RejectionDataTooLarge RejectionReason = "data_too_large"
	// RejectionDataRejected: a subscribing consumer refused the data.
	RejectionDataRejected RejectionReason = "data_rejected"
)

// RejectedError is a bug at the emit site, never something a user sent.
type RejectedError struct {
	Reason    RejectionReason
	EventType string
	Detail    string
}

func (e *RejectedError) Error() string { return e.Detail }

// ModificationType tells create, update and delete apart on a shared `modified` event.
type ModificationType string

const (
	ModificationCreated ModificationType = "created"
	ModificationUpdated ModificationType = "updated"
	ModificationDeleted ModificationType = "deleted"
)

// Input is an event as an emitter hands it over. ID is set when the event is
// built, so every consumer's entry for it shares the ID. Data must encode to a
// JSON object. A zero Time means now.
type Input struct {
	ID   uuid.UUID
	Type string
	Data any
	Time time.Time
}

// Event is a validated event about to be written.
type Event struct {
	id         uuid.UUID
	eventType  string
	data       json.RawMessage
	occurredAt time.Time
}

// NewEvent validates in. The error is a *RejectedError.
func NewEvent(in Input, now time.Time) (*Event, error) {
	invalid := func(detail string) error {
		return &RejectedError{Reason: RejectionInvalidEvent, EventType: in.Type, Detail: detail}
	}
	if in.ID == uuid.Nil {
		return nil, invalid("id Invalid uuid")
	}
	eventType := strings.TrimSpace(in.Type)
	switch {
	case eventType == "":
		return nil, invalid("type String must contain at least 1 character(s)")
	case len(eventType) > maxEventTypeLength:
		return nil, invalid(fmt.Sprintf("type String must contain at most %d character(s)", maxEventTypeLength))
	case !eventTypePattern.MatchString(eventType):
		return nil, invalid("type Must be lowercase and dot-namespaced, e.g. 'pki.certificate.issued'")
	}

	data, err := encodeData(in.Data)
	if err != nil {
		return nil, invalid("data " + err.Error())
	}
	if len(data) > MaxPayloadBytes {
		return nil, &RejectedError{
			Reason: RejectionDataTooLarge, EventType: eventType,
			Detail: fmt.Sprintf("data is %d bytes, over the %d byte limit; the outbox carries identifiers, not documents", len(data), MaxPayloadBytes),
		}
	}

	occurredAt := in.Time
	if occurredAt.IsZero() {
		occurredAt = now
	}
	return &Event{id: in.ID, eventType: eventType, data: data, occurredAt: occurredAt}, nil
}

// encodeData renders data the way JSON.stringify does (no HTML escaping), so
// the size limit counts the same bytes as the TS backend.
func encodeData(data any) (json.RawMessage, error) {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(data); err != nil {
		return nil, err
	}
	encoded := bytes.TrimSpace(buf.Bytes())
	if len(encoded) == 0 || encoded[0] != '{' {
		return nil, fmt.Errorf("Expected object, received %s", jsonKind(encoded)) //nolint:staticcheck // the message is the Zod issue text clients see
	}
	return encoded, nil
}

func jsonKind(encoded []byte) string {
	switch {
	case len(encoded) == 0, string(encoded) == "null":
		return "null"
	case encoded[0] == '[':
		return "array"
	case encoded[0] == '"':
		return "string"
	case encoded[0] == 't', encoded[0] == 'f':
		return "boolean"
	default:
		return "number"
	}
}

func (e *Event) ID() uuid.UUID         { return e.id }
func (e *Event) Type() string          { return e.eventType }
func (e *Event) Data() json.RawMessage { return e.data }
func (e *Event) OccurredAt() time.Time { return e.occurredAt }

// Definition names an event type: com.infisical.<domain>.<entity>.<action>.v<version>.
// Segments are lower-kebab, entity singular, action past tense. Bump the
// version only on a breaking change to the data.
type Definition struct {
	eventType string
}

// Define validates the name's parts.
func Define(domain, entity, action string, version int) (Definition, error) {
	for _, segment := range []struct{ label, value string }{{"domain", domain}, {"entity", entity}, {"action", action}} {
		if !segmentPattern.MatchString(segment.value) {
			return Definition{}, fmt.Errorf("Event %s '%s' must be lower-kebab-case, e.g. 'secret-import'", segment.label, segment.value)
		}
	}
	if version < 1 {
		return Definition{}, fmt.Errorf("Event version '%d' must be a positive integer", version)
	}
	return Definition{eventType: fmt.Sprintf("com.infisical.%s.%s.%s.v%d", domain, entity, action, version)}, nil
}

// MustDefine is Define for package-level definitions: a bad name fails at boot.
func MustDefine(domain, entity, action string, version int) Definition {
	definition, err := Define(domain, entity, action, version)
	if err != nil {
		panic(err)
	}
	return definition
}

func (d Definition) Type() string { return d.eventType }

// Build returns an event of this type with a fresh ID, ready to emit.
func (d Definition) Build(data any) Input {
	return Input{ID: uuid.New(), Type: d.eventType, Data: data}
}

// SourceOf is the CloudEvents source of an event type. Names from before the
// naming convention have no domain segment, so their first segment is used.
func SourceOf(eventType string) string {
	segments := strings.Split(eventType, ".")
	domain := segments[0]
	if strings.HasPrefix(eventType, "com.infisical.") && len(segments) > 2 {
		domain = segments[2]
	}
	return "urn:infisical:" + domain
}
