package service

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
)

const (
	EventConsumerName      = "alert"
	ResolutionConsumerName = "alert-message-resolution"
	ResolutionRetryEvent   = "com.infisical.alert.message.update-failed.v1"
)

type OutboxEvent struct {
	ID, Type     string
	Time         time.Time
	Data         json.RawMessage
	FinalAttempt bool
}
type EventStatus string

const (
	Delivered EventStatus = "delivered"
	Failed    EventStatus = "failed"
	Retry     EventStatus = "retry"
)

type EventResult struct {
	ID     string
	Status EventStatus
	Error  string
}
type eventPayload struct {
	OrgID        string   `json:"orgId"`
	ProjectID    *string  `json:"projectId"`
	ResourceType string   `json:"resourceType"`
	ResourceID   *string  `json:"resourceId"`
	TargetIDs    []string `json:"targetIds"`
}

func ValidateEventData(data json.RawMessage) error {
	_, err := parseEvent(data)
	return err
}

func parseEvent(data json.RawMessage) (eventPayload, error) {
	var p eventPayload
	if err := json.Unmarshal(data, &p); err != nil {
		return p, fmt.Errorf("invalid JSON object")
	}
	if uuid.Validate(p.OrgID) != nil {
		return p, fmt.Errorf("invalid orgId")
	}
	p.ResourceType = strings.TrimSpace(p.ResourceType)
	if !eventText(p.ResourceType) {
		return p, fmt.Errorf("invalid resourceType")
	}
	for _, value := range []*string{p.ProjectID, p.ResourceID} {
		if value == nil {
			continue
		}
		*value = strings.TrimSpace(*value)
		if !eventText(*value) {
			return p, fmt.Errorf("invalid projectId or resourceId")
		}
	}
	if len(p.TargetIDs) < 1 || len(p.TargetIDs) > models.MaxTargetIDsPerEvent {
		return p, fmt.Errorf("expected 1 to %d targetIds", models.MaxTargetIDsPerEvent)
	}
	for i, id := range p.TargetIDs {
		p.TargetIDs[i] = strings.TrimSpace(id)
		if !eventText(p.TargetIDs[i]) {
			return p, fmt.Errorf("invalid targetId")
		}
	}
	return p, nil
}
func eventText(s string) bool { return len(s) > 0 && len([]rune(s)) <= 255 }
func (r *Registry) EventTriggeredKeys() map[string]bool {
	out := map[string]bool{}
	for _, kind := range r.ResourceTypes() {
		for _, e := range r.Get(kind).Events {
			if e.Trigger == models.TriggerEvent {
				out[e.Key] = true
			}
		}
	}
	return out
}
func (r *Registry) MessageClosingKeys() map[string]bool {
	out := map[string]bool{}
	for _, kind := range r.ResourceTypes() {
		if resolver := r.Get(kind).MessageResolver; resolver != nil {
			for _, key := range resolver.ClosingEvents {
				out[key] = true
			}
		}
	}
	return out
}

type EventConsumer struct{ dispatch *Dispatch }

func NewEventConsumer(d *Dispatch) *EventConsumer { return &EventConsumer{dispatch: d} }
func (c *EventConsumer) SubscribesTo(kind string) bool {
	return c.dispatch.alerts.deps.Registry.EventTriggeredKeys()[kind]
}
func (c *EventConsumer) Handle(ctx context.Context, events []OutboxEvent) []EventResult {
	results := make([]EventResult, 0, len(events))
	for _, event := range events {
		results = append(results, c.handle(ctx, event))
	}
	return results
}
func (c *EventConsumer) handle(ctx context.Context, event OutboxEvent) EventResult {
	result := EventResult{ID: event.ID, Status: Delivered}
	payload, err := parseEvent(event.Data)
	if err != nil {
		result.Status = Failed
		result.Error = "Unreadable alert event payload: " + err.Error()
		return result
	}
	registry := c.dispatch.alerts.deps.Registry
	p := registry.Get(payload.ResourceType)
	if p == nil || !slices.ContainsFunc(p.Events, func(e Event) bool { return e.Trigger == models.TriggerEvent && e.Key == event.Type }) {
		result.Status = Failed
		result.Error = fmt.Sprintf("No alert provider for resource type '%s' declares '%s' as an event-triggered alert", payload.ResourceType, event.Type)
		return result
	}
	scope := models.Scope{OrgID: payload.OrgID, ProjectID: payload.ProjectID}
	found := []store.EventScope{{Scope: scope, ResourceType: payload.ResourceType, ResourceID: payload.ResourceID, EventType: event.Type}}
	for _, source := range registry.FindEventsBySource(EventRef{payload.ResourceType, event.Type}) {
		found = append(found, store.EventScope{Scope: scope, ResourceType: source.ResourceType, EventType: source.EventKey})
	}
	var failures []string
	for _, query := range found {
		alerts, err := c.dispatch.ListForEvent(ctx, query)
		if err != nil {
			return retryEvent(event, err.Error())
		}
		for _, alert := range alerts {
			outcome, err := c.dispatch.RunEvent(ctx, alert, TargetQuery{EventID: event.ID, OccurredAt: event.Time, TargetIDs: payload.TargetIDs, Data: event.Data})
			if err != nil {
				return retryEvent(event, err.Error())
			}
			if outcome == DeliveryFailed || outcome == DeliveryPartial {
				failures = append(failures, "alert "+alert.ID()+": "+string(outcome))
			}
		}
	}
	if len(failures) > 0 {
		return retryEvent(event, strings.Join(failures, "; "))
	}
	return result
}

type ResolutionConsumer struct{ resolution *Resolution }

func NewResolutionConsumer(r *Resolution) *ResolutionConsumer {
	return &ResolutionConsumer{resolution: r}
}
func (c *ResolutionConsumer) SubscribesTo(kind string) bool {
	return kind == ResolutionRetryEvent || c.resolution.alerts.deps.Registry.MessageClosingKeys()[kind]
}
func (c *ResolutionConsumer) Handle(ctx context.Context, events []OutboxEvent) []EventResult {
	results := make([]EventResult, 0, len(events))
	for _, event := range events {
		results = append(results, c.handle(ctx, event))
	}
	return results
}
func (c *ResolutionConsumer) handle(ctx context.Context, event OutboxEvent) EventResult {
	payload, err := parseEvent(event.Data)
	if err != nil {
		return EventResult{ID: event.ID, Status: Failed, Error: "Unreadable alert message resolution payload: " + err.Error()}
	}
	failures, err := c.resolution.Resolve(ctx, models.Scope{OrgID: payload.OrgID, ProjectID: payload.ProjectID}, payload.ResourceType, payload.TargetIDs)
	if err != nil {
		return retryEvent(event, err.Error())
	}
	if len(failures) > 0 {
		return retryEvent(event, strings.Join(failures, "; "))
	}
	return EventResult{ID: event.ID, Status: Delivered}
}
func retryEvent(event OutboxEvent, message string) EventResult {
	status := Retry
	if event.FinalAttempt {
		status = Failed
	}
	return EventResult{ID: event.ID, Status: status, Error: message}
}
