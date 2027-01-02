package announcementtest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/announcement/models"
)

type FakeStore struct {
	mu    sync.Mutex
	users map[uuid.UUID]models.UserState
}

func NewFakeStore(users map[uuid.UUID]models.UserState) *FakeStore {
	f := &FakeStore{users: make(map[uuid.UUID]models.UserState, len(users))}
	for id, user := range users {
		f.users[id] = clone(user)
	}
	return f
}

func (f *FakeStore) FindUserState(_ context.Context, id uuid.UUID) (*models.UserState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	u, ok := f.users[id]
	if !ok {
		return nil, nil
	}
	result := clone(u)
	return &result, nil
}

func (f *FakeStore) MarkSeen(_ context.Context, id uuid.UUID, announcement string) (*models.UserState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	u, ok := f.users[id]
	if !ok {
		return nil, nil
	}
	u.LastSeen = &announcement
	f.users[id] = u
	result := clone(u)
	return &result, nil
}

func clone(user models.UserState) models.UserState {
	if user.LastSeen != nil {
		last := *user.LastSeen
		user.LastSeen = &last
	}
	return user
}
