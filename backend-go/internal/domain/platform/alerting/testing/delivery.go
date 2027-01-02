package alertingtest

import (
	"context"
	"slices"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (p *FakeHistory) Create(_ context.Context, entry *models.HistoryEntry) error {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	r := entry.Record()
	if _, ok := p.f.alerts[r.AlertID]; !ok {
		return errutil.DatabaseErr("Alert not found")
	}
	if _, ok := p.f.history[r.ID]; ok {
		return errutil.DatabaseErr("Alert history already stored")
	}
	for _, d := range r.Deliveries {
		if d.ChannelID != nil {
			if _, ok := p.f.channels[*d.ChannelID]; !ok {
				return errutil.DatabaseErr("Alert channel not found")
			}
		}
	}
	r.TriggeredAt = new(time.Now())
	p.f.history[r.ID] = r
	return nil
}
func (p *FakeHistory) ListRecentlyAlertedTargets(_ context.Context, id string, targets []string, since time.Time, _ pgtx.ReadFrom) ([]store.TargetDelivery, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	out := []store.TargetDelivery{}
	for k := range p.f.history {
		r := p.f.history[k]
		if r.AlertID != id || r.TriggeredAt.Before(since) {
			continue
		}
		for _, d := range r.Deliveries {
			if d.Status == models.RunSuccess && d.ChannelID != nil && slices.Contains(targets, d.TargetID) {
				row := store.TargetDelivery{ChannelID: *d.ChannelID, TargetID: d.TargetID}
				if !slices.Contains(out, row) {
					out = append(out, row)
				}
			}
		}
	}
	return out, nil
}
func (p *FakeHistory) ListDeliveredChannelIDsForEvent(_ context.Context, id, event string, _ pgtx.ReadFrom) ([]string, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	out := []string{}
	for k := range p.f.history {
		r := p.f.history[k]
		if r.AlertID != id || r.EventID == nil || *r.EventID != event {
			continue
		}
		for _, d := range r.Deliveries {
			if d.Status == models.RunSuccess && d.ChannelID != nil && !slices.Contains(out, *d.ChannelID) {
				out = append(out, *d.ChannelID)
			}
		}
	}
	return out, nil
}
func (p *FakeHistory) ListDeliveredTargets(_ context.Context, id string, channels, targets []string, since time.Time, _ pgtx.ReadFrom) ([]store.DeliveredTarget, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	out := []store.DeliveredTarget{}
	if len(channels) == 0 {
		return out, nil
	}
	delivered := map[string]map[string]time.Time{}
	for k := range p.f.history {
		r := p.f.history[k]
		if r.AlertID != id {
			continue
		}
		for _, d := range r.Deliveries {
			if d.Status != models.RunSuccess || d.ChannelID == nil || !slices.Contains(channels, *d.ChannelID) || !slices.Contains(targets, d.TargetID) {
				continue
			}
			perChannel := delivered[d.TargetID]
			if perChannel == nil {
				perChannel = map[string]time.Time{}
				delivered[d.TargetID] = perChannel
			}
			if ts := perChannel[*d.ChannelID]; ts.Before(*r.TriggeredAt) {
				perChannel[*d.ChannelID] = *r.TriggeredAt
			}
		}
	}
	for target, perChannel := range delivered {
		if len(perChannel) < len(channels) {
			continue
		}
		var latest time.Time
		allRecent := true
		for _, ts := range perChannel {
			if ts.After(latest) {
				latest = ts
			}
			allRecent = allRecent && !ts.Before(since)
		}
		out = append(out, store.DeliveredTarget{TargetID: target, LastDeliveredAt: &latest, DeliveredOnEveryChannelSince: allRecent})
	}
	return out, nil
}
func (p *FakeHistory) ListLatestRuns(_ context.Context, ids []string, _ pgtx.ReadFrom) ([]store.LatestRun, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	latest := map[string]store.LatestRun{}
	for k := range p.f.history {
		r := p.f.history[k]
		if !slices.Contains(ids, r.AlertID) {
			continue
		}
		row, ok := latest[r.AlertID]
		if !ok || r.TriggeredAt.After(*row.TriggeredAt) {
			latest[r.AlertID] = store.LatestRun{AlertID: r.AlertID, TriggeredAt: new(*r.TriggeredAt), Status: r.Status}
		}
	}
	keys := make([]string, 0, len(latest))
	for id := range latest {
		keys = append(keys, id)
	}
	slices.Sort(keys)
	out := make([]store.LatestRun, 0, len(keys))
	for _, id := range keys {
		out = append(out, latest[id])
	}
	return out, nil
}
func (p *FakeHistory) DeleteBatchOlderThan(_ context.Context, before time.Time, limit int) (int, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	var ids []string
	for id := range p.f.history {
		if p.f.history[id].TriggeredAt.Before(before) {
			ids = append(ids, id)
		}
	}
	slices.SortFunc(ids, func(a, b string) int {
		return chronological(*p.f.history[a].TriggeredAt, a, *p.f.history[b].TriggeredAt, b)
	})
	if limit >= 0 && limit < len(ids) {
		ids = ids[:limit]
	}
	for _, id := range ids {
		delete(p.f.history, id)
	}
	return len(ids), nil
}
func (p *FakeSlackMessages) Create(_ context.Context, m *models.SlackMessage) error {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	r := m.Record()
	if _, ok := p.f.messages[r.ID]; ok {
		return errutil.DatabaseErr("Alert message already stored")
	}
	if r.AlertID != nil {
		if _, ok := p.f.alerts[*r.AlertID]; !ok {
			return errutil.DatabaseErr("Alert not found")
		}
	}
	if r.AlertChannelID != nil {
		if _, ok := p.f.channels[*r.AlertChannelID]; !ok {
			return errutil.DatabaseErr("Alert channel not found")
		}
	}
	r.CreatedAt = time.Now()
	p.f.messages[r.ID] = r
	return nil
}
func (p *FakeSlackMessages) ListByTargets(_ context.Context, org, kind string, ids []string, _ pgtx.ReadFrom) ([]store.MessageWithSource, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	var rows []models.SlackMessageRecord
	for id := range p.f.messages {
		r := p.f.messages[id]
		if r.OrgID == org && r.ResourceType == kind && slices.Contains(ids, r.TargetID) {
			rows = append(rows, r)
		}
	}
	slices.SortFunc(rows, func(a, b models.SlackMessageRecord) int { return chronological(a.CreatedAt, a.ID, b.CreatedAt, b.ID) })
	out := make([]store.MessageWithSource, 0, len(rows))
	for i := range rows {
		r := &rows[i]
		out = append(out, store.MessageWithSource{Message: models.RestoreSlackMessage(r), Source: p.f.messageSource(r)})
	}
	return out, nil
}
func (f *FakeStore) messageSource(r *models.SlackMessageRecord) *store.MessageSource {
	if r.AlertID == nil || r.AlertChannelID == nil {
		return nil
	}
	a, ok := f.alerts[*r.AlertID]
	if !ok {
		return nil
	}
	c, ok := f.channels[*r.AlertChannelID]
	if !ok {
		return nil
	}
	c = models.RestoreChannel(&c).Record()
	_, member := f.memberships[a.ID][c.ID]
	return &store.MessageSource{AlertEnabled: a.Enabled, ChannelEnabled: c.Enabled, IsMember: member, ChannelEncryptedConfig: c.EncryptedConfig, ChannelProjectID: c.ProjectID}
}
func (p *FakeSlackMessages) DeleteByID(_ context.Context, id string) error {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	delete(p.f.messages, id)
	return nil
}
func (p *FakeSlackMessages) DetachFromAlerts(_ context.Context, ids []string) error {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	for id := range p.f.messages {
		r := p.f.messages[id]
		if r.AlertID == nil || !slices.Contains(ids, *r.AlertID) {
			continue
		}
		source := p.f.messageSource(&r)
		if source == nil || !source.AlertEnabled || !source.ChannelEnabled || !source.IsMember {
			delete(p.f.messages, id)
			continue
		}
		r.AlertID = nil
		r.AlertChannelID = nil
		r.DetachedEncryptedConfig = source.ChannelEncryptedConfig
		r.DetachedProjectID = source.ChannelProjectID
		p.f.messages[id] = r
	}
	return nil
}
func (p *FakeSlackMessages) DeleteCreatedBefore(_ context.Context, before time.Time) (int, error) {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	count := 0
	for id := range p.f.messages {
		if p.f.messages[id].CreatedAt.Before(before) {
			delete(p.f.messages, id)
			count++
		}
	}
	return count, nil
}
