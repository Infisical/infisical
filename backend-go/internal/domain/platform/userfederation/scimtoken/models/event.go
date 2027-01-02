package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// EventType is stored in scim_events.eventType and shown to admins, so the values never change.
type EventType string

const (
	EventListUsers    EventType = "list-users"
	EventGetUser      EventType = "get-user"
	EventCreateUser   EventType = "create-user"
	EventUpdateUser   EventType = "update-user"
	EventReplaceUser  EventType = "replace-user"
	EventDeleteUser   EventType = "delete-user"
	EventListGroups   EventType = "list-groups"
	EventGetGroup     EventType = "get-group"
	EventCreateGroup  EventType = "create-group"
	EventUpdateGroup  EventType = "update-group"
	EventReplaceGroup EventType = "replace-group"
	EventDeleteGroup  EventType = "delete-group"
)

// Event is one SCIM request an identity provider made to an org, kept so admins can see what
// their provider did.
type Event struct {
	ID        uuid.UUID
	OrgID     uuid.UUID
	EventType *string
	// Event is the stored JSON payload, nil when the row has none.
	Event     json.RawMessage
	CreatedAt time.Time
	UpdatedAt time.Time
}

func NewEvent(orgID uuid.UUID, eventType EventType, payload map[string]any, now time.Time) (*Event, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	name := string(eventType)
	return &Event{ID: uuid.New(), OrgID: orgID, EventType: &name, Event: raw, CreatedAt: now, UpdatedAt: now}, nil
}
