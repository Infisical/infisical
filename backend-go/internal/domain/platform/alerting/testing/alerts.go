package alertingtest

import (
	"cmp"
	"context"
	"slices"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (p *FakeAlerts) Find(_ context.Context, id string, _ pgtx.ReadFrom) (*models.Alert, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	r, ok := p.f.alerts[id]
	if !ok {
		return nil, nil
	}
	return p.f.alert(&r), nil
}
func (p *FakeAlerts) FindForUpdate(ctx context.Context, id string) (*models.Alert, error) {
	return p.Find(ctx, id, pgtx.Primary)
}
func (p *FakeAlerts) list(match func(*models.AlertRecord) bool, byID bool) []*models.Alert {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	rows := []models.AlertRecord{}
	for id := range p.f.alerts {
		r := p.f.alerts[id]
		if match(&r) {
			rows = append(rows, r)
		}
	}
	slices.SortFunc(rows, func(a, b models.AlertRecord) int {
		if byID {
			return cmp.Compare(a.ID, b.ID)
		}
		return chronological(a.CreatedAt, a.ID, b.CreatedAt, b.ID)
	})
	out := make([]*models.Alert, 0, len(rows))
	for i := range rows {
		out = append(out, p.f.alert(&rows[i]))
	}
	return out
}
func (p *FakeAlerts) hasEnabledChannel(id string) bool {
	for c := range p.f.memberships[id] {
		if p.f.channels[c].Enabled {
			return true
		}
	}
	return false
}
func (p *FakeAlerts) ListEnabledScheduled(_ context.Context, kind string, _ pgtx.ReadFrom) ([]*models.Alert, error) {
	return p.list(func(r *models.AlertRecord) bool {
		return r.ResourceType == kind && r.TriggerType == models.TriggerScheduled && r.Enabled && p.hasEnabledChannel(r.ID)
	}, false), nil
}
func matchEvent(r *models.AlertRecord, s store.EventScope) bool {
	return r.OrgID == s.OrgID && r.EventType == s.EventType && r.ResourceType == s.ResourceType && equalNullable(r.ResourceID, s.ResourceID)
}
func (p *FakeAlerts) ListEnabledForEvent(_ context.Context, s store.EventScope, _ pgtx.ReadFrom) ([]*models.Alert, error) {
	return p.list(func(r *models.AlertRecord) bool {
		return matchEvent(r, s) &&
			(!hasValue(s.ProjectID) || r.ProjectID == nil || equalNullable(r.ProjectID, s.ProjectID)) &&
			r.Enabled && r.TriggerType == models.TriggerEvent && p.hasEnabledChannel(r.ID)
	}, false), nil
}
func (p *FakeAlerts) ListByScope(_ context.Context, s store.ScopeFilter, _ pgtx.ReadFrom) ([]*models.Alert, error) {
	return p.list(func(r *models.AlertRecord) bool {
		return scopeMatches(r.Scope, s.Scope) && r.ResourceType == s.ResourceType &&
			((!s.ScopeWideOnly && s.ResourceID == nil) || equalNullable(r.ResourceID, s.ResourceID)) && (s.Enabled == nil || *s.Enabled == r.Enabled)
	}, false), nil
}
func (p *FakeAlerts) ListByChannel(_ context.Context, id string, _ pgtx.ReadFrom) ([]*models.Alert, error) {
	return p.list(func(r *models.AlertRecord) bool { _, ok := p.f.memberships[r.ID][id]; return ok }, false), nil
}
func (p *FakeAlerts) FindScopedDuplicate(_ context.Context, s store.EventScope, _ pgtx.ReadFrom) (*models.Alert, error) {
	rows := p.list(func(r *models.AlertRecord) bool { return matchEvent(r, s) && equalNullable(r.ProjectID, s.ProjectID) }, false)
	if len(rows) == 0 {
		return nil, nil
	}
	return rows[0], nil
}
func (p *FakeAlerts) CountForResource(_ context.Context, s models.Scope, kind, resource string) (int, error) {
	return len(p.list(func(r *models.AlertRecord) bool {
		return scopeMatches(r.Scope, s) && r.ResourceType == kind && r.ResourceID != nil && *r.ResourceID == resource
	}, false)), nil
}
func (p *FakeAlerts) CountInScope(_ context.Context, s models.Scope, exclude []string) (int, error) {
	return len(p.list(func(r *models.AlertRecord) bool {
		return scopeMatches(r.Scope, s) && r.ActorType != "platform" && !slices.Contains(exclude, r.ResourceType)
	}, false)), nil
}
func (p *FakeAlerts) ListBySelector(_ context.Context, s store.Selector, _ pgtx.ReadFrom) ([]*models.Alert, error) {
	return p.list(func(r *models.AlertRecord) bool {
		if s.IDs != nil {
			return slices.Contains(s.IDs, r.ID)
		}
		return r.ResourceID != nil && slices.Contains(s.ResourceIDs, *r.ResourceID) && r.ResourceType == s.ResourceType &&
			(s.OrgID == "" || r.OrgID == s.OrgID) && (!hasValue(s.ProjectID) || equalNullable(r.ProjectID, s.ProjectID))
	}, false), nil
}
func (p *FakeAlerts) ListByResourceTypeForUpdate(_ context.Context, kind, project string) ([]*models.Alert, error) {
	return p.list(func(r *models.AlertRecord) bool {
		return r.ResourceType == kind && r.ProjectID != nil && *r.ProjectID == project
	}, true), nil
}
func (p *FakeAlerts) ListResourceIDs(_ context.Context, kind string, after *string, limit int, _ pgtx.ReadFrom) ([]string, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	out := []string{}
	for id := range p.f.alerts {
		r := p.f.alerts[id]
		if r.ResourceType == kind && r.ResourceID != nil && (after == nil || *after < *r.ResourceID) && !slices.Contains(out, *r.ResourceID) {
			out = append(out, *r.ResourceID)
		}
	}
	slices.Sort(out)
	if limit >= 0 && limit < len(out) {
		out = out[:limit]
	}
	return out, nil
}
func (p *FakeAlerts) ListRecipientsForResources(_ context.Context, f store.ResourceRecipients, _ pgtx.ReadFrom) ([]store.ResourceRecipient, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	out := []store.ResourceRecipient{}
	for id := range p.f.alerts {
		r := p.f.alerts[id]
		if r.ResourceType != f.ResourceType || r.ResourceID == nil || !slices.Contains(f.ResourceIDs, *r.ResourceID) {
			continue
		}
		for id := range p.f.memberships[r.ID] {
			c := p.f.channels[id]
			if c.Type != f.ChannelType {
				continue
			}
			for _, principal := range c.Recipients {
				row := store.ResourceRecipient{ResourceID: *r.ResourceID, PrincipalID: principal.ID}
				if principal.Type == f.PrincipalType && !slices.Contains(out, row) {
					out = append(out, row)
				}
			}
		}
	}
	return out, nil
}
func duplicate(a, b *models.AlertRecord) bool {
	return a.ID != b.ID && a.ResourceID != nil && a.ResourceType != "cert-manager.application" && scopeMatches(a.Scope, b.Scope) &&
		a.ResourceType == b.ResourceType && a.EventType == b.EventType && equalNullable(a.ResourceID, b.ResourceID)
}
func (p *FakeAlerts) Create(_ context.Context, a *models.Alert) (*models.Alert, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	r := a.Record()
	if _, ok := p.f.alerts[r.ID]; ok {
		return nil, errutil.DatabaseErr("Alert already stored")
	}
	for id := range p.f.alerts {
		other := p.f.alerts[id]
		if duplicate(&r, &other) {
			return nil, errutil.Conflict("An alert for this resource and event already exists")
		}
	}
	r.CreatedAt = time.Now()
	r.UpdatedAt = r.CreatedAt
	p.f.alerts[r.ID] = r
	p.f.attach(&r)
	return models.RestoreAlert(&r), nil
}
func (f *FakeStore) attach(r *models.AlertRecord) {
	if f.memberships[r.ID] == nil {
		f.memberships[r.ID] = map[string]time.Time{}
	}
	now := time.Now()
	for _, id := range r.ChannelIDs {
		if _, ok := f.channels[id]; ok {
			if _, present := f.memberships[r.ID][id]; !present {
				f.memberships[r.ID][id] = now
			}
		}
	}
}
func (p *FakeAlerts) Save(_ context.Context, a *models.Alert) (*models.Alert, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	r := a.Record()
	old, ok := p.f.alerts[r.ID]
	if !ok {
		return nil, nil
	}
	old.Name, old.Description, old.Condition, old.Enabled = r.Name, r.Description, r.Condition, r.Enabled
	old.UpdatedAt = time.Now()
	p.f.alerts[r.ID] = old
	for id := range p.f.memberships[r.ID] {
		if !slices.Contains(r.ChannelIDs, id) {
			delete(p.f.memberships[r.ID], id)
		}
	}
	old.ChannelIDs = r.ChannelIDs
	p.f.attach(&old)
	return models.RestoreAlert(&old), nil
}
func (p *FakeAlerts) MoveToResource(_ context.Context, kind, from, to string) error {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	for id := range p.f.alerts {
		row := p.f.alerts[id]
		if row.ResourceType != kind || row.ResourceID == nil || *row.ResourceID != from {
			continue
		}
		row.ResourceID = &to
		for id := range p.f.alerts {
			other := p.f.alerts[id]
			if duplicate(&row, &other) {
				return errutil.Conflict("An alert for this resource and event already exists")
			}
		}
	}
	for id := range p.f.alerts {
		row := p.f.alerts[id]
		if row.ResourceType == kind && row.ResourceID != nil && *row.ResourceID == from {
			row.ResourceID = &to
			row.UpdatedAt = time.Now()
			p.f.alerts[id] = row
		}
	}
	return nil
}
func (p *FakeAlerts) DeleteByIDs(_ context.Context, ids []string) (int, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	count := 0
	for _, id := range ids {
		if _, ok := p.f.alerts[id]; ok {
			count++
			delete(p.f.alerts, id)
		}
		delete(p.f.memberships, id)
	}
	for id, r := range p.f.history {
		if slices.Contains(ids, r.AlertID) {
			delete(p.f.history, id)
		}
	}
	for id := range p.f.messages {
		r := p.f.messages[id]
		if r.AlertID != nil && slices.Contains(ids, *r.AlertID) {
			delete(p.f.messages, id)
		}
	}
	return count, nil
}
