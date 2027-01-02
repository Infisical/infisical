package alertingtest

import (
	"cmp"
	"slices"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
)

type FakeStore struct {
	mu          sync.Mutex
	alerts      map[string]models.AlertRecord
	channels    map[string]models.ChannelRecord
	memberships map[string]map[string]time.Time
	history     map[string]models.HistoryRecord
	messages    map[string]models.SlackMessageRecord
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		alerts: map[string]models.AlertRecord{}, channels: map[string]models.ChannelRecord{}, memberships: map[string]map[string]time.Time{},
		history: map[string]models.HistoryRecord{}, messages: map[string]models.SlackMessageRecord{},
	}
}

type FakeAlerts struct{ f *FakeStore }
type FakeChannels struct{ f *FakeStore }
type FakeHistory struct{ f *FakeStore }
type FakeSlackMessages struct{ f *FakeStore }

func (f *FakeStore) Alerts() store.Alerts               { return &FakeAlerts{f} }
func (f *FakeStore) Channels() store.Channels           { return &FakeChannels{f} }
func (f *FakeStore) History() store.History             { return &FakeHistory{f} }
func (f *FakeStore) SlackMessages() store.SlackMessages { return &FakeSlackMessages{f} }

func equalNullable(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}
func hasValue(p *string) bool { return p != nil && *p != "" }
func scopeMatches(a, b models.Scope) bool {
	return a.OrgID == b.OrgID && equalNullable(a.ProjectID, b.ProjectID)
}
func chronological(a time.Time, aid string, b time.Time, bid string) int {
	if order := a.Compare(b); order != 0 {
		return order
	}
	return cmp.Compare(aid, bid)
}
func (f *FakeStore) alert(r *models.AlertRecord) *models.Alert {
	r.ChannelIDs = []string{}
	for id := range f.memberships[r.ID] {
		r.ChannelIDs = append(r.ChannelIDs, id)
	}
	slices.SortFunc(r.ChannelIDs, func(a, b string) int { return chronological(f.memberships[r.ID][a], a, f.memberships[r.ID][b], b) })
	return models.RestoreAlert(r)
}
func sortRecipients(rows []models.Recipient) {
	slices.SortFunc(rows, func(a, b models.Recipient) int {
		if order := cmp.Compare(a.Type, b.Type); order != 0 {
			return order
		}
		return cmp.Compare(a.ID, b.ID)
	})
}
