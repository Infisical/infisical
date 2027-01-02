package suborgtest

import (
	"context"
	"maps"
	"sync"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/suborg/models"
	"github.com/infisical/api/internal/domain/platform/suborg/store"
	"github.com/infisical/api/internal/platform/errutil"
)

type member struct {
	org   uuid.UUID
	actor accesscontrol.Actor
}

type FakeStore struct {
	mu      sync.Mutex
	rows    map[uuid.UUID]models.Record
	members map[member]string
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{rows: make(map[uuid.UUID]models.Record), members: make(map[member]string)}
}

func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	rows, members := maps.Clone(f.rows), maps.Clone(f.members)
	f.mu.Unlock()
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows, f.members = rows, members
	}
}

func (f *FakeStore) Find(id uuid.UUID) *models.Record {
	f.mu.Lock()
	defer f.mu.Unlock()
	if row, ok := f.rows[id]; ok {
		return &row
	}
	return nil
}

func (f *FakeStore) Create(_ context.Context, r *models.Record) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, exists := f.rows[r.ID]; exists {
		return errutil.DatabaseErr("Failed to create sub-organization")
	}
	f.rows[r.ID] = *r
	return nil
}

func (f *FakeStore) Delete(_ context.Context, root, id uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r, ok := f.rows[id]; !ok || r.RootID != root {
		return false, nil
	}
	delete(f.rows, id)
	for key := range f.members {
		if key.org == id {
			delete(f.members, key)
		}
	}
	return true, nil
}

func (f *FakeStore) HasMember(_ context.Context, id uuid.UUID, actor accesscontrol.Actor) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, exists := f.members[member{id, actor}]
	return exists, nil
}

func (f *FakeStore) AddMember(_ context.Context, id uuid.UUID, actor accesscontrol.Actor, role string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, exists := f.rows[id]; !exists {
		return errutil.DatabaseErr("Failed to add sub-organization member")
	}
	key := member{id, actor}
	if _, exists := f.members[key]; exists {
		return errutil.BadRequest("You are already a member of this sub-organization")
	}
	f.members[key] = role
	return nil
}
