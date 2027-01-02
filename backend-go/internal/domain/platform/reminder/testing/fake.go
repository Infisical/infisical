package remindertest

import (
	"context"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/api/internal/domain/platform/reminder/models"
	"github.com/infisical/api/internal/domain/platform/reminder/store"
)

type Scope struct {
	OrgID, ProjectID string
	Deleted          bool
}
type FakeStore struct {
	mu        sync.Mutex
	reminders map[string]models.Reminder
	scopes    map[string]Scope
}

func NewFakeStore() *FakeStore {
	return &FakeStore{reminders: map[string]models.Reminder{}, scopes: map[string]Scope{}}
}
func (f *FakeStore) AddSecret(id string, scope Scope) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.scopes[id] = scope
}
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	snapshot := maps.Clone(f.reminders)
	f.mu.Unlock()
	return func() { f.mu.Lock(); defer f.mu.Unlock(); f.reminders = snapshot }
}
func (f *FakeStore) Find(_ context.Context, id string) (*models.Reminder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.reminders[id]
	if !ok {
		return nil, nil
	}
	return &r, nil
}
func (f *FakeStore) FindForUpdate(_ context.Context, id string) (*models.Reminder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.reminders {
		if r.Record().ID == id {
			return &r, nil
		}
	}
	return nil, nil
}
func (f *FakeStore) List(_ context.Context, ids []string) ([]models.Reminder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Reminder{}
	for id, r := range f.reminders {
		if slices.Contains(ids, id) {
			out = append(out, r)
		}
	}
	return out, nil
}
func (f *FakeStore) ListDue(_ context.Context, from, to time.Time) ([]store.Due, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []store.Due{}
	for id, r := range f.reminders {
		scope, ok := f.scopes[id]
		date := r.Record().NextReminderDate
		if ok && !scope.Deleted && !date.Before(from) && !date.After(to) {
			out = append(out, store.Due{Reminder: r, OrgID: scope.OrgID, ProjectID: scope.ProjectID})
		}
	}
	slices.SortFunc(out, func(a, b store.Due) int {
		ar, br := a.Reminder.Record(), b.Reminder.Record()
		if n := ar.NextReminderDate.Compare(br.NextReminderDate); n != 0 {
			return n
		}
		return strings.Compare(ar.ID, br.ID)
	})
	return out, nil
}
func (f *FakeStore) Save(_ context.Context, id string, schedule models.Reminder, keepMessage, keepRepeat bool) (string, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := schedule.Record()
	old, exists := f.reminders[id]
	r.SecretID = &id
	r.UpdatedAt = time.Now()
	if exists {
		o := old.Record()
		r.ID, r.CreatedAt = o.ID, o.CreatedAt
		if keepMessage {
			r.Message = o.Message
		}
		if keepRepeat {
			r.RepeatDays = o.RepeatDays
		}
		if r.FromDate == nil {
			r.FromDate = o.FromDate
		}
	} else {
		r.ID = uuid.NewString()
		r.CreatedAt = r.UpdatedAt
	}
	f.reminders[id] = models.RestoreReminder(r)
	return r.ID, !exists, nil
}
func (f *FakeStore) Advance(_ context.Context, id string, next time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for key, r := range f.reminders {
		rec := r.Record()
		if rec.ID == id {
			rec.NextReminderDate = next
			rec.UpdatedAt = time.Now()
			f.reminders[key] = models.RestoreReminder(rec)
			break
		}
	}
	return nil
}
func (f *FakeStore) Delete(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for key, r := range f.reminders {
		if r.Record().ID == id {
			delete(f.reminders, key)
			break
		}
	}
	return nil
}
func (f *FakeStore) DeleteBySecret(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.reminders, id)
	return nil
}
