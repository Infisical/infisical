// Package models holds the project webhook and its rules.
// Spec: backend/src/services/webhook/.
//
// A webhook posts an event to a URL whenever something under a folder of one environment changes.
// The URL and signing key are stored encrypted with the project's secret-manager data key, so the
// model carries ciphertext and the service encrypts and decrypts around it.
package models

import (
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Type decides the body shape a delivery uses.
type Type string

const (
	TypeGeneral        Type = "general"
	TypeSlack          Type = "slack"
	TypeMicrosoftTeams Type = "microsoft-teams"
)

// ParseType accepts the values the API enum allows.
func ParseType(s string) (Type, error) {
	switch Type(s) {
	case TypeGeneral, TypeSlack, TypeMicrosoftTeams:
		return Type(s), nil
	}
	return "", errutil.Invalid("Invalid enum value. Expected 'general' | 'slack' | 'microsoft-teams', received '"+s+"'", "type")
}

// Event is what a webhook can be told about.
type Event string

const (
	EventSecretModified        Event = "secrets.modified"
	EventSecretRotationFailed  Event = "secrets.rotation-failed"
	EventHoneyTokenTriggered   Event = "honey-token.triggered"
	EventChangeRequestModified Event = "secrets.change-request.modified"
	EventAccessRequestModified Event = "secrets.access-request.modified"
	EventTest                  Event = "test"
)

// SubscribableEvents are the events an events filter may list.
var SubscribableEvents = []Event{
	EventSecretModified, EventSecretRotationFailed, EventHoneyTokenTriggered,
	EventChangeRequestModified, EventAccessRequestModified,
}

func IsSubscribable(e Event) bool { return slices.Contains(SubscribableEvents, e) }

// Status is the outcome of the last delivery.
type Status string

const (
	StatusSuccess Status = "success"
	StatusFailed  Status = "failed"
)

// Environment is the environment a webhook watches.
type Environment struct {
	ID   uuid.UUID
	Slug string
	Name string
}

// Record is a webhook as stored.
type Record struct {
	ID                  uuid.UUID
	ProjectID           string
	Environment         Environment
	SecretPath          string
	Type                Type
	IsDisabled          bool
	LastStatus          *string
	LastRunErrorMessage *string
	EncryptedURL        []byte
	EncryptedPassKey    []byte
	// FilteredEvents is the stored allowlist, unvalidated: older rows may hold names no longer offered.
	FilteredEvents []string
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

// Webhook is one project webhook.
type Webhook struct{ rec Record }

// NewInput is what creating a webhook needs. The URL and key are already encrypted.
type NewInput struct {
	ProjectID        string
	Environment      Environment
	SecretPath       string
	Type             Type
	EncryptedURL     []byte
	EncryptedPassKey []byte
	Events           []Event
}

func New(in NewInput) *Webhook {
	path := in.SecretPath
	if path == "" {
		path = "/"
	}
	return &Webhook{rec: Record{
		ID: uuid.New(), ProjectID: in.ProjectID, Environment: in.Environment, SecretPath: path, Type: in.Type,
		EncryptedURL: in.EncryptedURL, EncryptedPassKey: in.EncryptedPassKey, FilteredEvents: eventNames(in.Events),
	}}
}

func Restore(rec Record) *Webhook { return &Webhook{rec: rec} }

func (w *Webhook) Record() Record           { return w.rec }
func (w *Webhook) ID() uuid.UUID            { return w.rec.ID }
func (w *Webhook) ProjectID() string        { return w.rec.ProjectID }
func (w *Webhook) Environment() Environment { return w.rec.Environment }
func (w *Webhook) SecretPath() string       { return w.rec.SecretPath }
func (w *Webhook) Type() Type               { return w.rec.Type }

// EventsFilter is the stored allowlist restricted to events still offered. Empty means every event.
func (w *Webhook) EventsFilter() []Event {
	out := []Event{}
	for _, name := range w.rec.FilteredEvents {
		if IsSubscribable(Event(name)) {
			out = append(out, Event(name))
		}
	}
	return out
}

// SetDisabled turns delivery off or on.
func (w *Webhook) SetDisabled(disabled bool) { w.rec.IsDisabled = disabled }

// FilterEvents replaces the allowlist; an empty list delivers every event.
func (w *Webhook) FilterEvents(events []Event) { w.rec.FilteredEvents = eventNames(events) }

// RecordDelivery stores the outcome of a delivery; a nil failure is a success.
func (w *Webhook) RecordDelivery(failure error) {
	status := string(StatusSuccess)
	w.rec.LastStatus, w.rec.LastRunErrorMessage = &status, nil
	if failure != nil {
		status = string(StatusFailed)
		msg := failure.Error()
		w.rec.LastStatus, w.rec.LastRunErrorMessage = &status, &msg
	}
}

// Wants reports whether an event at eventPath should be delivered to this webhook.
func (w *Webhook) Wants(event Event, eventPath string) bool {
	if w.rec.IsDisabled {
		return false
	}
	if len(w.rec.FilteredEvents) > 0 && !slices.Contains(w.rec.FilteredEvents, string(event)) {
		return false
	}
	if event == EventAccessRequestModified {
		return !haveDisjointLiteralPrefixes(eventPath, w.rec.SecretPath)
	}
	return pathMatches(eventPath, w.rec.SecretPath)
}

// CheckURL refuses a Slack webhook whose URL is not a Slack incoming webhook.
func CheckURL(t Type, raw string) error {
	if t != TypeSlack {
		return nil
	}
	if u, err := url.Parse(raw); err != nil || u.Hostname() != "hooks.slack.com" {
		return errutil.Invalid("Incoming Webhook URL is invalid.", "webhookUrl")
	}
	return nil
}

// NormalizePath applies the router's removeTrailingSlash.
func NormalizePath(p string) string {
	if p == "/" {
		return p
	}
	return strings.TrimSuffix(p, "/")
}

func eventNames(events []Event) []string {
	out := make([]string, len(events))
	for i, e := range events {
		out[i] = string(e)
	}
	return out
}
