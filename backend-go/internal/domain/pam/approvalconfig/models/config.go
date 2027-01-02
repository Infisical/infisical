// Package models holds the PAM folder approval configuration: the folder's approver notification settings and the
// legacy Slack channel notification configs, which can only be removed.
// Spec: backend/src/ee/services/pam-access-request/pam-access-request-service.ts.
package models

import (
	"encoding/json"
	"slices"
	"time"

	"github.com/google/uuid"
)

type NotificationEvent string

const (
	EventAccessRequested       NotificationEvent = "access-requested"
	EventAccessRequestApproved NotificationEvent = "access-request-approved"
	EventAccessRequestDenied   NotificationEvent = "access-request-denied"
	EventAccessRequestBypassed NotificationEvent = "access-request-bypassed"
)

func (e NotificationEvent) Valid() bool {
	switch e {
	case EventAccessRequested, EventAccessRequestApproved, EventAccessRequestDenied, EventAccessRequestBypassed:
		return true
	}
	return false
}

type NotificationChannel struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// NotificationConfig posts a folder's access request events to Slack channels.
type NotificationConfig struct {
	ID                    uuid.UUID
	FolderID              uuid.UUID
	WorkflowIntegrationID uuid.UUID
	Channels              []NotificationChannel
	Events                []NotificationEvent
	CreatedAt             time.Time
}

// ParseChannels reads stored channels, returning none when the stored value does not parse.
func ParseChannels(raw []byte) []NotificationChannel {
	var channels []NotificationChannel
	if json.Unmarshal(raw, &channels) != nil || channels == nil {
		return []NotificationChannel{}
	}
	return channels
}

// ParseEvents reads stored events, returning none when any stored value is unknown.
func ParseEvents(raw []byte) []NotificationEvent {
	var events []NotificationEvent
	if json.Unmarshal(raw, &events) != nil {
		return []NotificationEvent{}
	}
	for _, e := range events {
		if !e.Valid() {
			return []NotificationEvent{}
		}
	}
	if events == nil {
		return []NotificationEvent{}
	}
	return events
}

// Matches reports whether a config sent back by a client names the same integration, channels and events,
// in any order.
func (c NotificationConfig) Matches(integrationID uuid.UUID, channels []NotificationChannel, events []NotificationEvent) bool {
	return c.WorkflowIntegrationID == integrationID && sameSet(channelIDs(c.Channels), channelIDs(channels)) &&
		sameSet(eventNames(c.Events), eventNames(events))
}

func channelIDs(channels []NotificationChannel) []string {
	out := make([]string, 0, len(channels))
	for _, ch := range channels {
		out = append(out, ch.ID)
	}
	return out
}

func eventNames(events []NotificationEvent) []string {
	out := make([]string, 0, len(events))
	for _, e := range events {
		out = append(out, string(e))
	}
	return out
}

func sameSet(a, b []string) bool {
	a, b = slices.Clone(a), slices.Clone(b)
	slices.Sort(a)
	slices.Sort(b)
	return slices.Equal(a, b)
}

// Folder is the part of a PAM folder this capability reads and edits.
type Folder struct {
	ID                                  uuid.UUID
	ProjectID                           string
	Name                                string
	EmailApproversOnRequest             bool
	SlackApproversWorkflowIntegrationID *uuid.UUID
	SlackApproversAllowDecisions        bool
}

// SlackApprovers is who gets a Slack DM about new requests. A nil integration turns the DMs off, and decisions
// from the DM are only allowed while an integration is set.
type SlackApprovers struct {
	WorkflowIntegrationID *uuid.UUID
	AllowDecisions        bool
}

func NewSlackApprovers(integrationID *uuid.UUID, allowDecisions bool) SlackApprovers {
	return SlackApprovers{WorkflowIntegrationID: integrationID, AllowDecisions: integrationID != nil && allowDecisions}
}

const ProviderSlack = "slack"

// Integration is an organization's workflow integration (Slack, Microsoft Teams).
type Integration struct {
	ID        uuid.UUID
	Provider  string
	Slug      string
	Installed bool
}
