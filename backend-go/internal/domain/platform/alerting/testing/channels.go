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

func (p *FakeChannels) Find(_ context.Context, id string, _ pgtx.ReadFrom) (*models.Channel, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	r, ok := p.f.channels[id]
	if !ok {
		return nil, nil
	}
	return models.RestoreChannel(&r), nil
}
func (p *FakeChannels) ListByAlert(ctx context.Context, id string, source pgtx.ReadFrom) ([]*models.Channel, error) {
	return p.ListByAlerts(ctx, []string{id}, source)
}
func (p *FakeChannels) ListByAlertForUpdate(ctx context.Context, id string) ([]*models.Channel, error) {
	return p.ListByAlert(ctx, id, pgtx.Primary)
}
func (p *FakeChannels) ListByAlerts(_ context.Context, ids []string, _ pgtx.ReadFrom) ([]*models.Channel, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	seen := map[string]bool{}
	var recs []models.ChannelRecord
	for _, id := range ids {
		for c := range p.f.memberships[id] {
			if !seen[c] {
				seen[c] = true
				recs = append(recs, p.f.channels[c])
			}
		}
	}
	slices.SortFunc(recs, func(a, b models.ChannelRecord) int { return chronological(a.CreatedAt, a.ID, b.CreatedAt, b.ID) })
	out := make([]*models.Channel, 0, len(recs))
	for i := range recs {
		out = append(out, models.RestoreChannel(&recs[i]))
	}
	return out, nil
}
func (p *FakeChannels) ListAlertsByWorkflowIntegration(_ context.Context, id string, _ pgtx.ReadFrom) ([]store.AlertRef, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	out := []store.AlertRef{}
	for aid, channels := range p.f.memberships {
		for cid := range channels {
			if c := p.f.channels[cid]; c.WorkflowIntegrationID != nil && *c.WorkflowIntegrationID == id {
				a := p.f.alerts[aid]
				r := models.RestoreAlert(&a).Record()
				out = append(out, store.AlertRef{AlertID: aid, ProjectID: r.ProjectID})
				break
			}
		}
	}
	slices.SortFunc(out, func(a, b store.AlertRef) int { return cmp.Compare(a.AlertID, b.AlertID) })
	return out, nil
}
func (p *FakeChannels) Create(_ context.Context, c *models.Channel, alert string) (*models.Channel, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	if _, ok := p.f.alerts[alert]; !ok {
		return nil, errutil.DatabaseErr("Alert not found")
	}
	r := c.Record()
	if _, ok := p.f.channels[r.ID]; ok {
		return nil, errutil.DatabaseErr("Alert channel already stored")
	}
	r.CreatedAt = time.Now()
	r.UpdatedAt = r.CreatedAt
	saved := models.RestoreChannel(&r)
	sortRecipients(r.Recipients)
	p.f.channels[r.ID] = r
	if p.f.memberships[alert] == nil {
		p.f.memberships[alert] = map[string]time.Time{}
	}
	p.f.memberships[alert][r.ID] = time.Now()
	return saved, nil
}
func (p *FakeChannels) Save(_ context.Context, c *models.Channel) (*models.Channel, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	r := c.Record()
	old, ok := p.f.channels[r.ID]
	if !ok {
		return nil, nil
	}
	old.Name, old.Enabled, old.EncryptedConfig, old.WorkflowIntegrationID = r.Name, r.Enabled, r.EncryptedConfig, r.WorkflowIntegrationID
	old.UpdatedAt = time.Now()
	if c.HasReplacedRecipients() {
		sortRecipients(r.Recipients)
		old.Recipients = r.Recipients
	}
	p.f.channels[r.ID] = old
	return models.RestoreChannel(&old), nil
}
func (p *FakeChannels) DeleteByIDs(_ context.Context, ids []string) error {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	for _, id := range ids {
		delete(p.f.channels, id)
		for _, m := range p.f.memberships {
			delete(m, id)
		}
	}
	for id := range p.f.history {
		r := p.f.history[id]
		for i := range r.Deliveries {
			d := &r.Deliveries[i]
			if d.ChannelID != nil && slices.Contains(ids, *d.ChannelID) {
				d.ChannelID = nil
			}
		}
	}
	for id := range p.f.messages {
		r := p.f.messages[id]
		if r.AlertChannelID != nil && slices.Contains(ids, *r.AlertChannelID) {
			delete(p.f.messages, id)
		}
	}
	return nil
}
func (p *FakeChannels) listRecipients(match func(store.RecipientKey) bool) []store.RecipientInScope {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	out := []store.RecipientInScope{}
	for id := range p.f.channels {
		c := p.f.channels[id]
		for _, r := range c.Recipients {
			key := store.RecipientKey{ChannelID: id, Recipient: r}
			if match(key) {
				scope := c.Scope
				if scope.ProjectID != nil {
					scope.ProjectID = new(*scope.ProjectID)
				}
				out = append(out, store.RecipientInScope{RecipientKey: key, Scope: scope})
			}
		}
	}
	slices.SortFunc(out, func(a, b store.RecipientInScope) int {
		if n := cmp.Compare(a.ChannelID, b.ChannelID); n != 0 {
			return n
		}
		if n := cmp.Compare(a.Type, b.Type); n != 0 {
			return n
		}
		return cmp.Compare(a.ID, b.ID)
	})
	return out
}
func (p *FakeChannels) ListRecipientsByPrincipals(_ context.Context, groups []store.PrincipalGroup, _ pgtx.ReadFrom) ([]store.RecipientInScope, error) {
	return p.listRecipients(func(r store.RecipientKey) bool {
		for _, g := range groups {
			if r.Type == g.Type && slices.Contains(g.IDs, r.ID) {
				return true
			}
		}
		return false
	}), nil
}
func (p *FakeChannels) ListUserRecipients(_ context.Context, after *store.RecipientPosition, limit int, _ pgtx.ReadFrom) ([]store.RecipientInScope, error) {
	rows := p.listRecipients(func(r store.RecipientKey) bool {
		return r.Type == models.PrincipalUser && (after == nil || r.ChannelID > after.ChannelID || (r.ChannelID == after.ChannelID && r.ID > after.UserID))
	})
	if limit >= 0 && limit < len(rows) {
		rows = rows[:limit]
	}
	return rows, nil
}
func (p *FakeChannels) remove(match func(store.RecipientKey) bool) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	for id := range p.f.channels {
		c := p.f.channels[id]
		kept := make([]models.Recipient, 0, len(c.Recipients))
		for _, r := range c.Recipients {
			if !match(store.RecipientKey{ChannelID: id, Recipient: r}) {
				kept = append(kept, r)
			}
		}
		if len(kept) == len(c.Recipients) {
			continue
		}
		c.Recipients = kept
		if c.Type.Directed() && len(kept) == 0 && c.Enabled {
			c.Enabled = false
			c.UpdatedAt = time.Now()
		}
		p.f.channels[id] = c
	}
}
func (p *FakeChannels) DeleteRecipients(_ context.Context, keys []store.RecipientKey) error {
	set := make(map[store.RecipientKey]struct{}, len(keys))
	for _, key := range keys {
		set[key] = struct{}{}
	}
	p.remove(func(r store.RecipientKey) bool { _, ok := set[r]; return ok })
	return nil
}
func (p *FakeChannels) DeleteRecipientsByPrincipals(_ context.Context, g store.PrincipalGroup) error {
	p.remove(func(r store.RecipientKey) bool { return r.Type == g.Type && slices.Contains(g.IDs, r.ID) })
	return nil
}
