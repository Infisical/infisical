// Package service runs the cleanups a group exit leaves to event consumers: privileges, legacy project keys and
// Agent Vault personal values the member no longer reaches in the org's projects.
package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	events "github.com/infisical/api/internal/domain/platform/events/service"
)

// Event names and payloads are frozen: the access-control and organizations domains emit them.
const (
	GroupMembershipRemovedEvent = "com.infisical.organization.group-membership.removed.v1"
	OrgMembershipRemovedEvent   = "com.infisical.organization.membership.removed.v1"

	// ActorsPerCleanupTx bounds each transaction, since what one actor holds is not bounded.
	ActorsPerCleanupTx = 10

	maxOrgsPerEvent    = 100
	maxMembersPerEvent = 100
)

type ActorType string

const (
	ActorUser     ActorType = "user"
	ActorIdentity ActorType = "identity"
)

type actor struct {
	ActorType ActorType `json:"actorType"`
	ActorID   uuid.UUID `json:"actorId"`
}

func (a actor) validate() error {
	switch a.ActorType {
	case ActorUser, ActorIdentity:
	default:
		return fmt.Errorf("actorType must be user or identity, got %q", a.ActorType)
	}
	if a.ActorID == uuid.Nil {
		return errors.New("actorId is required")
	}
	return nil
}

type groupScopePayload struct {
	GroupID uuid.UUID   `json:"groupId"`
	OrgIDs  []uuid.UUID `json:"orgIds"`
	Members []actor     `json:"members"`
}

type orgMembershipPayload struct {
	actor
	OrgID uuid.UUID `json:"orgId"`
}

// Actors are the members one cleanup call works on, split by kind.
type Actors struct {
	UserIDs     []uuid.UUID
	IdentityIDs []uuid.UUID
}

// All lists users first, then identities: the order the org-access locks are requested in.
func (a Actors) All() []uuid.UUID {
	return append(append([]uuid.UUID{}, a.UserIDs...), a.IdentityIDs...)
}

type scope struct {
	orgIDs []uuid.UUID
	actors []actor
}

func parseScope(eventType string, data json.RawMessage) (scope, error) {
	switch eventType {
	case GroupMembershipRemovedEvent:
		var payload groupScopePayload
		if err := json.Unmarshal(data, &payload); err != nil {
			return scope{}, err
		}
		if payload.GroupID == uuid.Nil || payload.OrgIDs == nil || payload.Members == nil {
			return scope{}, errors.New("groupId, orgIds and members are required")
		}
		if len(payload.OrgIDs) > maxOrgsPerEvent || len(payload.Members) > maxMembersPerEvent {
			return scope{}, errors.New("too many orgs or members in one event")
		}
		for _, member := range payload.Members {
			if err := member.validate(); err != nil {
				return scope{}, err
			}
		}
		return scope{orgIDs: payload.OrgIDs, actors: payload.Members}, nil
	case OrgMembershipRemovedEvent:
		var payload orgMembershipPayload
		if err := json.Unmarshal(data, &payload); err != nil {
			return scope{}, err
		}
		if payload.OrgID == uuid.Nil {
			return scope{}, errors.New("orgId is required")
		}
		if err := payload.actor.validate(); err != nil {
			return scope{}, err
		}
		return scope{orgIDs: []uuid.UUID{payload.OrgID}, actors: []actor{payload.actor}}, nil
	}
	return scope{}, fmt.Errorf("unexpected event type %q", eventType)
}

func splitActors(actors []actor) Actors {
	split := Actors{UserIDs: []uuid.UUID{}, IdentityIDs: []uuid.UUID{}}
	for _, a := range actors {
		if a.ActorType == ActorUser {
			split.UserIDs = append(split.UserIDs, a.ActorID)
		} else {
			split.IdentityIDs = append(split.IdentityIDs, a.ActorID)
		}
	}
	return split
}

// CleanupOrg does one cleanup for a batch of actors in one org.
type CleanupOrg func(ctx context.Context, orgID uuid.UUID, actors Actors) error

// Consumer runs one cleanup for every org a group exit reached, in small actor batches, each its own call.
type Consumer struct {
	name       string
	logger     *slog.Logger
	cleanupOrg CleanupOrg
}

var _ events.Consumer = (*Consumer)(nil)

func NewConsumer(name string, logger *slog.Logger, cleanupOrg CleanupOrg) *Consumer {
	return &Consumer{name: name, logger: logger, cleanupOrg: cleanupOrg}
}

func (c *Consumer) Name() string { return c.name }

func (c *Consumer) SubscribesTo(eventType string) bool {
	return eventType == GroupMembershipRemovedEvent || eventType == OrgMembershipRemovedEvent
}

func (c *Consumer) ValidateData(eventType string, data json.RawMessage) error {
	_, err := parseScope(eventType, data)
	return err
}

func (c *Consumer) Handle(ctx context.Context, batch []events.Event) ([]eventmodels.Result, error) {
	return events.RunSerially(ctx, batch, c.handleEvent), nil
}

func (c *Consumer) handleEvent(ctx context.Context, event events.Event) (eventmodels.Result, error) {
	sc, err := parseScope(event.Type, event.Data)
	if err != nil {
		return eventmodels.Result{EventID: event.ID, Status: eventmodels.ResultFailed,
			Error: "Unreadable group exit event: " + err.Error()}, nil
	}
	var failures []string
	for _, orgID := range sc.orgIDs {
		for start := 0; start < len(sc.actors); start += ActorsPerCleanupTx {
			end := min(start+ActorsPerCleanupTx, len(sc.actors))
			if err := c.cleanupOrg(ctx, orgID, splitActors(sc.actors[start:end])); err != nil {
				c.logger.ErrorContext(ctx, c.name+": failed", "orgId", orgID, "eventId", event.ID, "error", err)
				failures = append(failures, fmt.Sprintf("org %s: %s", orgID, err.Error()))
			}
		}
	}
	if len(failures) > 0 {
		return eventmodels.Result{EventID: event.ID, Status: eventmodels.ResultRetry, Error: strings.Join(failures, "; ")}, nil
	}
	return eventmodels.Result{EventID: event.ID, Status: eventmodels.ResultDelivered}, nil
}
