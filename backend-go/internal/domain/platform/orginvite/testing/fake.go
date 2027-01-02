package orginvitetest

import (
	"context"
	"maps"
	"sync"
	"time"

	"github.com/google/uuid"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/orginvite/models"
)

type FakeStore struct {
	mu       sync.Mutex
	users    map[string]models.User
	members  map[uuid.UUID]ac.MembershipRecord
	codes    map[[2]uuid.UUID]models.Code
	verified map[uuid.UUID]bool
}

func NewFakeStore() *FakeStore {
	return &FakeStore{users: make(map[string]models.User), members: make(map[uuid.UUID]ac.MembershipRecord),
		codes: make(map[[2]uuid.UUID]models.Code), verified: make(map[uuid.UUID]bool)}
}
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	users, members, codes, verified := maps.Clone(f.users), maps.Clone(f.members), maps.Clone(f.codes), maps.Clone(f.verified)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.users, f.members, f.codes, f.verified = users, members, codes, verified
	}
}
func (f *FakeStore) FindUser(_ context.Context, email string) (*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if u, ok := f.users[email]; ok {
		return &u, nil
	}
	return nil, nil
}
func (f *FakeStore) FindUserByID(_ context.Context, id uuid.UUID) (*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, u := range f.users {
		if u.ID == id {
			return &u, nil
		}
	}
	return nil, nil
}
func (f *FakeStore) EnsureUser(_ context.Context, email string) (*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	u, ok := f.users[email]
	if !ok {
		u = models.User{ID: uuid.New(), Username: email, Email: email}
		f.users[email] = u
	}
	return &u, nil
}
func (f *FakeStore) FindMembership(_ context.Context, org, user uuid.UUID) (*ac.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id := range f.members {
		m := f.members[id]
		if m.Scope == ac.OrgScope(org) && m.Actor.ID == user {
			return ac.RestoreMembership(m), nil
		}
	}
	return nil, nil
}
func (f *FakeStore) FindMembershipByID(_ context.Context, id uuid.UUID) (*ac.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if m, ok := f.members[id]; ok {
		return ac.RestoreMembership(m), nil
	}
	return nil, nil
}
func (f *FakeStore) InsertMembership(_ context.Context, m *ac.Membership) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.members[m.ID()] = m.Record()
	return nil
}
func (f *FakeStore) FindCode(_ context.Context, org, user uuid.UUID) (*models.Code, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if c, ok := f.codes[[2]uuid.UUID{org, user}]; ok {
		return &c, nil
	}
	return nil, nil
}
func (f *FakeStore) ReplaceCode(_ context.Context, org, user uuid.UUID, hash string, expiry time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.codes[[2]uuid.UUID{org, user}] = models.Code{ID: uuid.New(), Hash: hash, ExpiresAt: expiry}
	return nil
}
func (f *FakeStore) DeleteCode(_ context.Context, id uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for k, c := range f.codes {
		if c.ID == id {
			delete(f.codes, k)
			return true, nil
		}
	}
	return false, nil
}
func (f *FakeStore) MarkVerified(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.verified[id] = true
	return nil
}
func (f *FakeStore) Verified(id uuid.UUID) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.verified[id]
}
func (f *FakeStore) MarkInvited(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if m, ok := f.members[id]; ok && m.Status == ac.OrgMembershipInvited {
		now := time.Now()
		m.LastInvitedAt = &now
		f.members[id] = m
	}
	return nil
}
func (*FakeStore) LockOrganization(context.Context, uuid.UUID) error { return nil }
