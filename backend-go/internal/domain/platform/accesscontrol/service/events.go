package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Event names are frozen: events already in the outbox and the org-access reconcile consumer read them.
const (
	GroupMembershipRemovedEvent = "com.infisical.organization.group-membership.removed.v1"
	GroupMembershipAddedEvent   = "com.infisical.access-control.group-membership.added.v1"
)

// Caps keep each event well under the outbox payload limit.
const (
	orgsPerEvent    = 100
	membersPerEvent = 100
)

// Event is one outbox event. Data is encoded as the event's JSON payload.
type Event struct {
	ID   uuid.UUID
	Type string
	Data any
}

// EventEmitter writes events to the outbox in the caller's transaction. Events owns it.
type EventEmitter interface {
	Emit(ctx context.Context, tx *pgtx.Tx, events []Event) error
}

// EventActor is a user or identity as event payloads name it.
type EventActor struct {
	ActorType string    `json:"actorType"`
	ActorID   uuid.UUID `json:"actorId"`
}

type GroupMembershipAddedData struct {
	GroupID uuid.UUID    `json:"groupId"`
	OrgID   uuid.UUID    `json:"orgId"`
	Members []EventActor `json:"members"`
}

// GroupScopeData is a snapshot taken at removal: the rows can be gone before the consumer runs.
type GroupScopeData struct {
	GroupID uuid.UUID    `json:"groupId"`
	OrgIDs  []uuid.UUID  `json:"orgIds"`
	Members []EventActor `json:"members"`
}

func toEventActors(members []models.GroupMember) []EventActor {
	actors := make([]EventActor, len(members))
	for i, member := range members {
		actors[i] = EventActor{ActorType: string(member.Actor.Kind), ActorID: member.Actor.ID}
	}
	return actors
}

// pages splits items into pages of size. An empty list is still one page, so the event still goes out.
func pages[T any](items []T, size int) [][]T {
	if len(items) == 0 {
		return [][]T{{}}
	}
	var out [][]T
	for start := 0; start < len(items); start += size {
		out = append(out, items[start:min(start+size, len(items))])
	}
	return out
}

func groupMembershipAddedEvents(groupID, orgID uuid.UUID, actors []EventActor) []Event {
	if len(actors) == 0 {
		return nil
	}
	var events []Event
	for _, members := range pages(actors, membersPerEvent) {
		events = append(events, Event{ID: uuid.New(), Type: GroupMembershipAddedEvent, Data: GroupMembershipAddedData{GroupID: groupID, OrgID: orgID, Members: members}})
	}
	return events
}

// groupMembershipRemovedEvents is one event per (org page, member page), so every member gets rechecked in every org.
func groupMembershipRemovedEvents(groupID uuid.UUID, orgIDs []uuid.UUID, actors []EventActor) []Event {
	if len(actors) == 0 {
		return nil
	}
	seen := map[uuid.UUID]bool{}
	var distinct []uuid.UUID
	for _, id := range orgIDs {
		if !seen[id] {
			seen[id] = true
			distinct = append(distinct, id)
		}
	}
	var events []Event
	for _, orgPage := range pages(distinct, orgsPerEvent) {
		for _, memberPage := range pages(actors, membersPerEvent) {
			events = append(events, Event{ID: uuid.New(), Type: GroupMembershipRemovedEvent, Data: GroupScopeData{GroupID: groupID, OrgIDs: orgPage, Members: memberPage}})
		}
	}
	return events
}
