package service

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type EventRef struct{ ResourceType, EventKey string }
type Event struct {
	Key            string
	Trigger        models.TriggerType
	ParseCondition func(json.RawMessage) (json.RawMessage, error)
	Source         *EventRef
}

type ResourceScope struct {
	models.Scope
	ResourceID *string
}
type Provider struct {
	ResourceType                                                                       string
	Events                                                                             []Event
	AssertPermission                                                                   func(context.Context, *auth.Identity, models.PermissionAction, ResourceScope) error
	AssertResourceInScope                                                              func(context.Context, ResourceScope) error
	AssertConditionInScope                                                             func(context.Context, ResourceScope, json.RawMessage, json.RawMessage) error
	AssertChannelTypesAllowed                                                          func(context.Context, string, []models.ChannelType) error
	ResolveProjectID                                                                   func(context.Context, ResourceScope) (*string, error)
	ResourceNames                                                                      func(context.Context, string, []string) (map[string]string, error)
	Filters                                                                            func(context.Context, models.Scope, []models.AlertRecord) (map[string]Filters, error)
	Telemetry                                                                          func(TelemetryAction, models.AlertRecord) *TelemetryEvent
	WebhookSource                                                                      func(string, *string) string
	FindEventTargets                                                                   func(context.Context, TargetQuery) ([]Target, error)
	FindScheduledTargets                                                               func(context.Context, TargetQuery) ([]Target, error)
	BuildPayload                                                                       func(context.Context, models.AlertRecord, []Target) (Payload, error)
	DedupWindow                                                                        func(json.RawMessage) time.Duration
	RecordDeliveryFailures                                                             func(context.Context, models.AlertRecord, []DeliveryFailure) error
	SupportsScopeWideAlerts, ExemptFromScopeAlertLimit, SupportsMultipleAlertsPerEvent bool
	AllowsOneEmailToAllRecipients, IncludeLastRun, SendsAlertDescription               bool
	RecipientPolicy                                                                    RecipientPolicy
	MessageResolver                                                                    *MessageResolver
}

type Registry struct {
	mu        sync.RWMutex
	providers map[string]*Provider
	order     []string
	sealed    bool
}

func NewRegistry() *Registry { return &Registry{providers: map[string]*Provider{}} }
func (r *Registry) Register(p *Provider) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.sealed {
		return fmt.Errorf("alert provider '%s' registered after the registry was sealed", p.ResourceType)
	}
	if r.providers[p.ResourceType] != nil {
		return fmt.Errorf("alert provider already registered for resource type '%s'", p.ResourceType)
	}
	for _, event := range p.Events {
		if event.Trigger == models.TriggerScheduled && p.FindScheduledTargets == nil {
			return fmt.Errorf("alert provider '%s' declares scheduled event '%s' but does not implement findScheduledTargets", p.ResourceType, event.Key)
		}
		if event.Trigger == models.TriggerEvent && p.FindEventTargets == nil {
			return fmt.Errorf("alert provider '%s' declares event-triggered event '%s' but does not implement findEventTargets", p.ResourceType, event.Key)
		}
	}
	copy := *p
	copy.Events = slices.Clone(p.Events)
	for i := range copy.Events {
		if source := copy.Events[i].Source; source != nil {
			copy.Events[i].Source = new(*source)
		}
	}
	r.providers[p.ResourceType] = &copy
	r.order = append(r.order, p.ResourceType)
	return nil
}
func (r *Registry) Seal() { r.mu.Lock(); defer r.mu.Unlock(); r.sealed = true }
func (r *Registry) Get(kind string) *Provider {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.providers[kind]
}
func (r *Registry) Require(kind string) (*Provider, error) {
	p := r.Get(kind)
	if p == nil {
		return nil, errutil.BadRequest("No alert provider is registered for resource type '%s'", kind)
	}
	return p, nil
}
func (r *Registry) ResourceTypes() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return slices.Clone(r.order)
}
func (r *Registry) FindEventsBySource(ref EventRef) []EventRef {
	r.mu.RLock()
	defer r.mu.RUnlock()
	result := []EventRef{}
	for _, kind := range r.order {
		for _, event := range r.providers[kind].Events {
			if event.Trigger == models.TriggerEvent && event.Source != nil && *event.Source == ref {
				result = append(result, EventRef{kind, event.Key})
			}
		}
	}
	return result
}
func (p *Provider) Event(key string) (Event, error) {
	for _, event := range p.Events {
		if event.Key == key {
			return event, nil
		}
	}
	return Event{}, errutil.BadRequest("Event type '%s' is not supported by resource type '%s'", key, p.ResourceType)
}
func (p *Provider) permit(ctx context.Context, actor *auth.Identity, action models.PermissionAction, scope ResourceScope) error {
	if p.AssertPermission == nil {
		return errutil.NotImplemented("Alert permissions are not available for '%s'", p.ResourceType)
	}
	return p.AssertPermission(ctx, actor, action, scope)
}
func (p *Provider) project(ctx context.Context, s ResourceScope) (ResourceScope, error) {
	if !present(s.ProjectID) && p.ResolveProjectID != nil {
		var err error
		s.ProjectID, err = p.ResolveProjectID(ctx, s)
		return s, err
	}
	return s, nil
}
func (e Event) condition(raw json.RawMessage) (json.RawMessage, error) {
	if e.ParseCondition == nil {
		return nil, errutil.NotImplemented("Alert condition validation is not available for '%s'", e.Key)
	}
	condition, err := e.ParseCondition(raw)
	if err != nil {
		return nil, errutil.BadRequest("Invalid alert condition: %s", err)
	}
	return condition, nil
}
func present(s *string) bool { return s != nil && *s != "" }
