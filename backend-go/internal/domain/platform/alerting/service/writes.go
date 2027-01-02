package service

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const duplicateMessage = "An alert for this resource and event already exists"

type PreparedAlert struct {
	create             *models.Alert
	newChannels        []*models.Channel
	limit              *int
	exclude            []string
	limitedPerResource bool
	resourceName       *string
	id                 string
	readAt             time.Time
	patch              UpdateInput
	replace            bool
	ids, remove        []string
	changes            []channelChange
}
type ResourceLocks interface {
	LockAlertsPerResource(context.Context, string, string) error
}

func (s *Service) prepareCreate(ctx context.Context, actor *auth.Identity, in *CreateInput) (*PreparedAlert, *Provider, Cipher, error) {
	p, err := s.deps.Registry.Require(in.ResourceType)
	if err != nil {
		return nil, nil, nil, err
	}
	if !present(in.ResourceID) && !p.SupportsScopeWideAlerts {
		return nil, nil, nil, errutil.BadRequest("Alerts for resource type '%s' must be bound to a specific resource. Pass resourceId.", in.ResourceType)
	}
	scope, err := p.project(ctx, ResourceScope{Scope: models.Scope{OrgID: actor.OrgID.String(), ProjectID: in.ProjectID}, ResourceID: in.ResourceID})
	if err != nil {
		return nil, nil, nil, err
	}
	event, err := p.Event(in.EventType)
	if err != nil {
		return nil, nil, nil, err
	}
	condition, err := event.condition(in.Condition)
	if err != nil {
		return nil, nil, nil, err
	}
	if err := p.permit(ctx, actor, models.PermissionCreate, scope); err != nil {
		return nil, nil, nil, err
	}
	if p.AssertResourceInScope == nil {
		return nil, nil, nil, errutil.NotImplemented("Alert resource scope is not available for '%s'", p.ResourceType)
	}
	if err := p.AssertResourceInScope(ctx, scope); err != nil {
		return nil, nil, nil, err
	}
	if p.AssertConditionInScope != nil {
		if err := p.AssertConditionInScope(ctx, scope, condition, nil); err != nil {
			return nil, nil, nil, err
		}
	}
	if present(scope.ResourceID) && !p.SupportsMultipleAlertsPerEvent {
		existing, err := s.deps.Stores.Alerts().FindScopedDuplicate(ctx, store.EventScope{Scope: scope.Scope, ResourceType: p.ResourceType, EventType: event.Key, ResourceID: scope.ResourceID}, pgtx.Primary)
		if err != nil {
			return nil, nil, nil, err
		}
		if existing != nil {
			return nil, nil, nil, errutil.BadRequest(duplicateMessage)
		}
	}
	plan, cipher, err := s.planCreate(ctx, actor, p, event, scope, in, condition)
	if err != nil {
		return nil, nil, nil, err
	}
	if plan.limitedPerResource {
		r := plan.create.Record()
		plan.resourceName, err = resourceName(ctx, p, &r)
		if err != nil {
			return nil, nil, nil, err
		}
	}
	return plan, p, cipher, nil
}

const groupedEmailNotAllowed = "This alert type sends a separate email to each recipient. Remove sendOneEmailToAllRecipients from the email channel config."

func assertGroupedAllowed(p *Provider, channels []ChannelInput) error {
	if p.AllowsOneEmailToAllRecipients {
		return nil
	}
	for _, ch := range channels {
		if grouped(ch.Type, ch.Config) {
			return errutil.BadRequest(groupedEmailNotAllowed)
		}
	}
	return nil
}
func (s *Service) planCreate(ctx context.Context, actor *auth.Identity, p *Provider, event Event, scope ResourceScope, in *CreateInput, condition []byte) (*PreparedAlert, Cipher, error) {
	if err := models.AssertChannelCount(len(in.Channels)); err != nil {
		return nil, nil, err
	}
	if err := assertGroupedAllowed(p, in.Channels); err != nil {
		return nil, nil, err
	}
	if p.AssertChannelTypesAllowed != nil {
		kinds := make([]models.ChannelType, 0, len(in.Channels))
		for _, c := range in.Channels {
			kinds = append(kinds, c.Type)
		}
		if err := p.AssertChannelTypesAllowed(ctx, scope.OrgID, kinds); err != nil {
			return nil, nil, err
		}
	}
	cipher, err := s.cipher(ctx, scope.Scope)
	if err != nil {
		return nil, nil, err
	}
	cs := channelScope{actor: actor, scope: scope.Scope, creator: models.Creator{ActorID: new(actor.ActorID.String()), ActorType: string(actor.Actor)}, policy: p.RecipientPolicy, cipher: cipher}
	plan := &PreparedAlert{limitedPerResource: present(scope.ResourceID) && p.SupportsMultipleAlertsPerEvent}
	ids := make([]string, 0, len(in.Channels))
	for i := range in.Channels {
		ch, err := s.createChannel(ctx, &in.Channels[i], cs)
		if err != nil {
			return nil, nil, err
		}
		plan.newChannels = append(plan.newChannels, ch)
		ids = append(ids, ch.ID())
	}
	plan.create, err = models.NewAlert(&models.AlertRecord{Scope: scope.Scope, Creator: cs.creator, ResourceType: in.ResourceType,
		ResourceID: scope.ResourceID, EventType: in.EventType, TriggerType: event.Trigger, Name: in.Name, Description: in.Description, Condition: condition, ChannelIDs: ids}, in.Enabled)
	if err != nil {
		return nil, nil, err
	}
	if !p.ExemptFromScopeAlertLimit {
		if s.deps.Limits == nil {
			return nil, nil, errutil.NotImplemented("Alert scope limits are not available")
		}
		plan.limit, err = s.deps.Limits.AlertsPerScope(ctx, scope.OrgID)
		if err != nil {
			return nil, nil, err
		}
		for _, kind := range s.deps.Registry.ResourceTypes() {
			if s.deps.Registry.Get(kind).ExemptFromScopeAlertLimit {
				plan.exclude = append(plan.exclude, kind)
			}
		}
	}
	return plan, cipher, nil
}
func (s *Service) prepareUpdate(ctx context.Context, actor *auth.Identity, a *models.Alert, p *Provider, existing []*models.Channel, in UpdateInput) (*PreparedAlert, Cipher, error) {
	r := a.Record()
	if err := p.permit(ctx, actor, models.PermissionEdit, scopeOf(&r)); err != nil {
		return nil, nil, err
	}
	if in.Condition != nil {
		event, err := p.Event(r.EventType)
		if err != nil {
			return nil, nil, err
		}
		condition, err := event.condition(in.Condition)
		if err != nil {
			return nil, nil, err
		}
		if p.AssertConditionInScope != nil {
			if err := p.AssertConditionInScope(ctx, scopeOf(&r), condition, r.Condition); err != nil {
				return nil, nil, err
			}
		}
		in.Condition = condition
		if in.Condition == nil {
			in.Condition = []byte("null")
		}
	}
	byID := map[string]*models.Channel{}
	for _, c := range existing {
		byID[c.ID()] = c
	}
	if in.Channels != nil {
		if err := models.AssertChannelCount(len(in.Channels)); err != nil {
			return nil, nil, err
		}
		if err := assertGroupedAllowed(p, in.Channels); err != nil {
			return nil, nil, err
		}
		if p.AssertChannelTypesAllowed != nil {
			var kinds []models.ChannelType
			for _, c := range in.Channels {
				old := byID[c.ID]
				if old == nil || old.Record().Type != c.Type || (!old.Record().Enabled && c.Enabled != nil && *c.Enabled) {
					kinds = append(kinds, c.Type)
				}
			}
			if err := p.AssertChannelTypesAllowed(ctx, r.OrgID, kinds); err != nil {
				return nil, nil, err
			}
		}
	}
	cipher, err := s.cipher(ctx, r.Scope)
	if err != nil {
		return nil, nil, err
	}
	plan := &PreparedAlert{id: r.ID, readAt: r.UpdatedAt, patch: in, replace: in.Channels != nil}
	if !plan.replace {
		return plan, cipher, nil
	}
	for _, c := range in.Channels {
		if c.ID != "" && byID[c.ID] == nil {
			return nil, nil, errutil.BadRequest("Channel '%s' does not belong to this alert", c.ID)
		}
	}
	scope := channelScope{actor: actor, scope: r.Scope, creator: r.Creator, policy: p.RecipientPolicy, cipher: cipher}
	for i := range in.Channels {
		c := &in.Channels[i]
		if old := byID[c.ID]; old != nil {
			if c.Type == "" && grouped(old.Record().Type, c.Config) && !p.AllowsOneEmailToAllRecipients {
				return nil, nil, errutil.BadRequest(groupedEmailNotAllowed)
			}
			change, err := s.changeChannel(ctx, c, old, scope)
			if err != nil {
				return nil, nil, err
			}
			plan.changes = append(plan.changes, change)
			plan.ids = append(plan.ids, c.ID)
		} else {
			ch, err := s.createChannel(ctx, c, scope)
			if err != nil {
				return nil, nil, err
			}
			plan.newChannels = append(plan.newChannels, ch)
			plan.ids = append(plan.ids, ch.ID())
		}
	}
	for _, c := range existing {
		if !slices.Contains(plan.ids, c.ID()) {
			plan.remove = append(plan.remove, c.ID())
		}
	}
	return plan, cipher, nil
}
func (p *PreparedAlert) Apply(ctx context.Context, st store.Store) (*models.Alert, error) {
	if p == nil {
		return nil, errutil.BadRequest("A prepared alert is required")
	}
	if p.create != nil {
		return p.applyCreate(ctx, st)
	}
	current, err := st.Alerts().FindForUpdate(ctx, p.id)
	if err != nil {
		return nil, err
	}
	if current == nil {
		return nil, alertNotFound(p.id)
	}
	if err := current.AssertUnchangedSince(p.readAt); err != nil {
		return nil, err
	}
	patch := p.patch
	if patch.Name != nil {
		current.Rename(*patch.Name)
	}
	if patch.Description != nil {
		current.Describe(*patch.Description)
	}
	if patch.Enabled != nil {
		if *patch.Enabled {
			current.Enable()
		} else {
			current.Disable()
		}
	}
	if patch.Condition != nil {
		current.ChangeCondition(patch.Condition)
	}
	fresh := map[string]*models.Channel{}
	if p.replace {
		channels, err := st.Channels().ListByAlertForUpdate(ctx, p.id)
		if err != nil {
			return nil, err
		}
		for _, ch := range channels {
			fresh[ch.ID()] = ch
		}
		if err := current.ReplaceChannels(p.ids); err != nil {
			return nil, err
		}
	}
	saved, err := st.Alerts().Save(ctx, current)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, alertNotFound(p.id)
	}
	if !p.replace {
		return saved, nil
	}
	if len(p.remove) > 0 {
		if err := st.Channels().DeleteByIDs(ctx, p.remove); err != nil {
			return nil, err
		}
	}
	for i := range p.changes {
		change := &p.changes[i]
		ch := fresh[change.id]
		if ch == nil {
			return nil, changedAlert()
		}
		if err := change.apply(ch); err != nil {
			return nil, err
		}
		result, err := st.Channels().Save(ctx, ch)
		if err != nil {
			return nil, err
		}
		if result == nil {
			return nil, changedAlert()
		}
	}
	return saved, p.insertChannels(ctx, st, p.id)
}
func (p *PreparedAlert) applyCreate(ctx context.Context, st store.Store) (*models.Alert, error) {
	r := p.create.Record()
	if p.limitedPerResource {
		locks, ok := st.(ResourceLocks)
		if !ok {
			return nil, errutil.NotImplemented("Alert resource locks are not available")
		}
		if err := locks.LockAlertsPerResource(ctx, r.ResourceType, *r.ResourceID); err != nil {
			return nil, err
		}
		n, err := st.Alerts().CountForResource(ctx, r.Scope, r.ResourceType, *r.ResourceID)
		if err != nil {
			return nil, err
		}
		if n >= models.MaxAlertsPerResource {
			label := "This resource"
			if present(p.resourceName) {
				label = "'" + *p.resourceName + "'"
			}
			return nil, errutil.BadRequest("%s can have at most %d alerts. Delete one before adding another.", label, models.MaxAlertsPerResource)
		}
	}
	if p.limit != nil {
		n, err := st.Alerts().CountInScope(ctx, r.Scope, p.exclude)
		if err != nil {
			return nil, err
		}
		if n >= *p.limit {
			label := "organization"
			if present(r.ProjectID) {
				label = "project"
			}
			return nil, errutil.BadRequest("This %s already has the maximum of %d alerts. Delete alerts you no longer use before creating another.", label, *p.limit)
		}
	}
	created, err := st.Alerts().Create(ctx, p.create)
	if err != nil {
		var conflict *errutil.Error
		if errors.As(err, &conflict) && conflict.Message == duplicateMessage {
			return nil, errutil.BadRequest(duplicateMessage)
		}
		return nil, err
	}
	return created, p.insertChannels(ctx, st, r.ID)
}
func (p *PreparedAlert) insertChannels(ctx context.Context, st store.Store, id string) error {
	for _, ch := range p.newChannels {
		if _, err := st.Channels().Create(ctx, ch, id); err != nil {
			return err
		}
	}
	return nil
}
func (s *Service) execute(ctx context.Context, plan *PreparedAlert) (*models.Alert, []*models.Channel, error) {
	var a *models.Alert
	var channels []*models.Channel
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		var err error
		a, err = plan.Apply(ctx, st)
		if err != nil {
			return err
		}
		channels, err = st.Channels().ListByAlert(ctx, a.ID(), pgtx.Primary)
		return err
	})
	return a, channels, err
}
func (s *Service) Create(ctx context.Context, actor *auth.Identity, in *CreateInput) (*AlertView, error) {
	plan, p, cipher, err := s.prepareCreate(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	a, channels, err := s.execute(ctx, plan)
	if err != nil {
		return nil, err
	}
	return s.view(ctx, p, a, cipher, channels, false)
}
func (s *Service) Update(ctx context.Context, actor *auth.Identity, id string, in UpdateInput) (*AlertView, error) {
	a, p, err := s.find(ctx, actor, id, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	existing, err := s.deps.Stores.Channels().ListByAlert(ctx, id, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	plan, cipher, err := s.prepareUpdate(ctx, actor, a, p, existing, in)
	if err != nil {
		return nil, err
	}
	saved, channels, err := s.execute(ctx, plan)
	if err != nil {
		return nil, err
	}
	return s.view(ctx, p, saved, cipher, channels, true)
}
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id string) (*AlertView, error) {
	a, p, err := s.find(ctx, actor, id, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	r := a.Record()
	if err := p.permit(ctx, actor, models.PermissionDelete, scopeOf(&r)); err != nil {
		return nil, err
	}
	name, err := resourceName(ctx, p, &r)
	if err != nil {
		return nil, err
	}
	filters, err := filtersOf(ctx, p, r.Scope, []models.AlertRecord{r})
	if err != nil {
		return nil, err
	}
	if _, err := s.deleteSelected(ctx, s.deps.Tx, store.Selector{IDs: []string{id}}, false); err != nil {
		return nil, err
	}
	return &AlertView{AlertRecord: r, ResourceName: name, Filters: alertFilters(p, filters, r.ID)}, nil
}
func (s *Service) deleteSelected(ctx context.Context, runner pgtx.Runner[store.Store], selector store.Selector, detach bool) (int, error) {
	var count int
	err := runner.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		alerts, err := st.Alerts().ListBySelector(ctx, selector, pgtx.Primary)
		if err != nil || len(alerts) == 0 {
			return err
		}
		var ids []string
		for _, a := range alerts {
			ids = append(ids, a.ID())
		}
		if detach {
			if err := st.SlackMessages().DetachFromAlerts(ctx, ids); err != nil {
				return err
			}
		}
		channels, err := st.Channels().ListByAlerts(ctx, ids, pgtx.Primary)
		if err != nil {
			return err
		}
		count, err = st.Alerts().DeleteByIDs(ctx, ids)
		if err != nil {
			return err
		}
		ids = nil
		for _, ch := range channels {
			ids = append(ids, ch.ID())
		}
		return st.Channels().DeleteByIDs(ctx, ids)
	})
	return count, err
}
