// Package pamfoldertest holds the in-memory PAM folder store and the contract both stores pass.
package pamfoldertest

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/folder/models"
	"github.com/infisical/api/internal/domain/pam/folder/store"
)

type account struct {
	id         string
	folderID   uuid.UUID
	accessible bool
}

type member struct {
	store.Member
	orgID     uuid.UUID
	projectID string
	folderID  uuid.UUID
	userID    *uuid.UUID
	identity  *uuid.UUID
	groupID   *uuid.UUID
}

// FakeStore is an in-memory store.Store that also seeds the contract's fixtures.
type FakeStore struct {
	mu           sync.Mutex
	folders      map[uuid.UUID]models.Folder
	accounts     []account
	projectOrgs  map[string]uuid.UUID
	members      []*member
	groupMembers map[uuid.UUID][]uuid.UUID
	users        map[uuid.UUID]store.Recipient
	now          func() time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		folders: map[uuid.UUID]models.Folder{}, projectOrgs: map[string]uuid.UUID{},
		groupMembers: map[uuid.UUID][]uuid.UUID{}, users: map[uuid.UUID]store.Recipient{}, now: time.Now,
	}
}

var _ store.Store = (*FakeStore)(nil)

func (s *FakeStore) NewPamProject(*testing.T) (uuid.UUID, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	orgID, projectID := uuid.New(), uuid.NewString()
	s.projectOrgs[projectID] = orgID
	return orgID, projectID
}

func (s *FakeStore) NewUser(*testing.T) uuid.UUID {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := uuid.New()
	s.users[id] = store.Recipient{UserID: id, Email: id.String() + "@test.local", Username: id.String() + "@test.local"}
	return id
}

func (s *FakeStore) AddAccount(_ *testing.T, _ string, folderID uuid.UUID, accessible bool) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := uuid.NewString()
	s.accounts = append(s.accounts, account{id: id, folderID: folderID, accessible: accessible})
	return id
}

func (s *FakeStore) AddGroupAdmin(_ *testing.T, orgID uuid.UUID, projectID string, folderID, userID uuid.UUID) {
	s.mu.Lock()
	defer s.mu.Unlock()
	groupID := uuid.New()
	s.groupMembers[groupID] = append(s.groupMembers[groupID], userID)
	s.members = append(s.members, &member{
		Member: store.Member{ID: uuid.New(), IsActive: true, CreatedAt: s.now(), Roles: []store.Role{{Role: "admin"}}},
		orgID:  orgID, projectID: projectID, folderID: folderID, groupID: &groupID,
	})
}

func (s *FakeStore) Find(_ context.Context, id uuid.UUID) (*models.Folder, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if f, ok := s.folders[id]; ok {
		return &f, nil
	}
	return nil, nil
}

func (s *FakeStore) List(_ context.Context, projectID string, filter store.ListFilter) ([]models.Listed, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	filtered := len(filter.FolderIDs) > 0 || len(filter.AccountIDs) > 0
	out := []models.Listed{}
	for _, f := range s.folders {
		if f.ProjectID != projectID || !strings.Contains(strings.ToLower(f.Name), strings.ToLower(filter.Search)) {
			continue
		}
		folderVisible := !filtered || slices.Contains(filter.FolderIDs, f.ID.String())
		matched, count := folderVisible, 0
		for _, a := range s.accounts {
			if a.folderID != f.ID || !(folderVisible || slices.Contains(filter.AccountIDs, a.id)) {
				continue
			}
			matched = true
			if a.accessible || !filter.OnlyAccessible {
				count++
			}
		}
		if matched {
			out = append(out, models.Listed{Folder: f, AccountCount: count})
		}
	}
	slices.SortFunc(out, func(a, b models.Listed) int { return strings.Compare(a.Name, b.Name) })
	return out, nil
}

func (s *FakeStore) CountAccounts(_ context.Context, folderID uuid.UUID) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, a := range s.accounts {
		if a.folderID == folderID {
			n++
		}
	}
	return n, nil
}

func (s *FakeStore) CountInOrgTree(_ context.Context, rootOrgID uuid.UUID) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, f := range s.folders {
		if s.projectOrgs[f.ProjectID] == rootOrgID {
			n++
		}
	}
	return n, nil
}

func (s *FakeStore) nameTaken(projectID, name string, except uuid.UUID) bool {
	for _, f := range s.folders {
		if f.ProjectID == projectID && f.Name == name && f.ID != except {
			return true
		}
	}
	return false
}

func (s *FakeStore) Create(_ context.Context, projectID, name string, description *string) (*models.Folder, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.nameTaken(projectID, name, uuid.Nil) {
		return nil, nil
	}
	now := s.now().UTC()
	f := models.Folder{ID: uuid.New(), ProjectID: projectID, Name: name, Description: description, CreatedAt: now, UpdatedAt: now}
	s.folders[f.ID] = f
	return &f, nil
}

func (s *FakeStore) Update(_ context.Context, id uuid.UUID, change models.Update) (*models.Folder, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f, ok := s.folders[id]
	if !ok {
		return nil, false, nil
	}
	if change.Name != nil {
		if s.nameTaken(f.ProjectID, *change.Name, id) {
			return nil, true, nil
		}
		f.Name = *change.Name
	}
	if change.Description != nil || change.ClearDescription {
		f.Description = change.Description
	}
	f.UpdatedAt = s.now().UTC()
	s.folders[id] = f
	return &f, false, nil
}

func (s *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Folder, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f, ok := s.folders[id]
	if !ok {
		return nil, nil
	}
	delete(s.folders, id)
	return &f, nil
}

func (m *member) heldBy(actor store.Actor) bool {
	if actor.UserID != nil {
		return m.userID != nil && *m.userID == *actor.UserID
	}
	return m.identity != nil && actor.IdentityID != nil && *m.identity == *actor.IdentityID
}

func (s *FakeStore) findMember(projectID string, folderID uuid.UUID, actor store.Actor) *member {
	for _, m := range s.members {
		if m.projectID == projectID && m.folderID == folderID && m.heldBy(actor) {
			return m
		}
	}
	return nil
}

func (s *FakeStore) LockMember(_ context.Context, projectID string, folderID uuid.UUID, actor store.Actor) (*store.Member, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if m := s.findMember(projectID, folderID, actor); m != nil {
		out := m.Member
		out.Roles = slices.Clone(m.Roles)
		return &out, nil
	}
	return nil, nil
}

func (s *FakeStore) AddAdmin(_ context.Context, orgID uuid.UUID, projectID string, folderID uuid.UUID, actor store.Actor) (*store.Member, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.findMember(projectID, folderID, actor) != nil {
		return nil, nil
	}
	m := &member{
		Member: store.Member{ID: uuid.New(), IsActive: true, CreatedAt: s.now().UTC(), Roles: []store.Role{{Role: "admin"}}},
		orgID:  orgID, projectID: projectID, folderID: folderID, userID: actor.UserID, identity: actor.IdentityID,
	}
	s.members = append(s.members, m)
	out := m.Member
	return &out, nil
}

func (s *FakeStore) MakeAdmin(_ context.Context, membershipID uuid.UUID) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, m := range s.members {
		if m.ID == membershipID {
			m.Roles = []store.Role{{Role: "admin"}}
			m.IsActive = true
		}
	}
	return nil
}

func (s *FakeStore) DeleteMembers(_ context.Context, folderID uuid.UUID) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.members = slices.DeleteFunc(s.members, func(m *member) bool { return m.folderID == folderID })
	return nil
}

func (s *FakeStore) ListAdminRecipients(_ context.Context, projectID string, folderID uuid.UUID, now time.Time) ([]store.Recipient, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var ids []uuid.UUID
	for _, m := range s.members {
		if m.projectID != projectID || m.folderID != folderID || !m.IsActive || !m.hasActiveAdmin(now) {
			continue
		}
		if m.userID != nil {
			ids = append(ids, *m.userID)
		}
		if m.groupID != nil {
			ids = append(ids, s.groupMembers[*m.groupID]...)
		}
	}
	slices.SortFunc(ids, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	var out []store.Recipient
	for _, id := range slices.Compact(ids) {
		if u, ok := s.users[id]; ok {
			out = append(out, u)
		}
	}
	return out, nil
}

func (m *member) hasActiveAdmin(now time.Time) bool {
	for _, r := range m.Roles {
		if r.Role == "admin" && (!r.IsTemporary || (r.EndsAt != nil && r.EndsAt.After(now))) {
			return true
		}
	}
	return false
}

func (s *FakeStore) FindUser(_ context.Context, id uuid.UUID) (*store.Recipient, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if u, ok := s.users[id]; ok {
		return &u, nil
	}
	return nil, nil
}

// MemberCount counts the memberships on a folder, for rejection tests.
func (s *FakeStore) MemberCount(folderID uuid.UUID) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, m := range s.members {
		if m.folderID == folderID {
			n++
		}
	}
	return n
}

// Snapshot is for pgtx.NewInMemoryRunner: the returned func puts folders and memberships back.
func (s *FakeStore) Snapshot() func() {
	s.mu.Lock()
	defer s.mu.Unlock()
	members := make([]*member, len(s.members))
	for i, m := range s.members {
		c := *m
		c.Roles = slices.Clone(m.Roles)
		members[i] = &c
	}
	folders := make(map[uuid.UUID]models.Folder, len(s.folders))
	for k, v := range s.folders {
		folders[k] = v
	}
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.folders, s.members = folders, members
	}
}

// AddMember gives a user a direct folder membership holding one role.
func (s *FakeStore) AddMember(_ *testing.T, orgID uuid.UUID, projectID string, folderID, userID uuid.UUID, role string, active bool) uuid.UUID {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := &member{
		Member: store.Member{ID: uuid.New(), IsActive: active, CreatedAt: s.now(), Roles: []store.Role{{Role: role}}},
		orgID:  orgID, projectID: projectID, folderID: folderID, userID: &userID,
	}
	s.members = append(s.members, m)
	return m.ID
}

// MemberRoles are the roles and active flag of a user's direct membership on a folder.
func (s *FakeStore) MemberRoles(folderID, userID uuid.UUID) (roles []string, active bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, m := range s.members {
		if m.folderID == folderID && m.userID != nil && *m.userID == userID {
			for _, r := range m.Roles {
				roles = append(roles, r.Role)
			}
			return roles, m.IsActive
		}
	}
	return nil, false
}
