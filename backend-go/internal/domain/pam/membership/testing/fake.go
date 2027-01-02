// Package pammembershiptest holds the in-memory PAM membership store and the contract both stores pass.
package pammembershiptest

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/domain/pam/membership/store"
)

type row struct {
	models.Membership
	orgID     uuid.UUID
	projectID string
	resource  *models.Resource
}

type user struct {
	email, username string
}

// FakeStore is an in-memory store.Store that also seeds the contract's fixtures.
type FakeStore struct {
	mu             sync.Mutex
	rows           []*row
	users          map[uuid.UUID]user
	orgMembers     map[uuid.UUID]map[uuid.UUID]bool // org -> actor -> isActive
	orgGroups      map[uuid.UUID]map[uuid.UUID]bool // org -> group -> isActive
	groupUsers     map[uuid.UUID][]uuid.UUID
	groupIdents    map[uuid.UUID][]uuid.UUID
	accessRequests map[string][]uuid.UUID
	clock          time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		users: map[uuid.UUID]user{}, orgMembers: map[uuid.UUID]map[uuid.UUID]bool{}, orgGroups: map[uuid.UUID]map[uuid.UUID]bool{},
		groupUsers: map[uuid.UUID][]uuid.UUID{}, groupIdents: map[uuid.UUID][]uuid.UUID{}, accessRequests: map[string][]uuid.UUID{},
		clock: time.Now(),
	}
}

var _ store.Store = (*FakeStore)(nil)

// Snapshot copies the state so an in-memory runner can restore it when the work fails.
func (s *FakeStore) Snapshot() func() {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows := make([]*row, len(s.rows))
	for i, r := range s.rows {
		c := *r
		c.Grants = slices.Clone(r.Grants)
		rows[i] = &c
	}
	requests := map[string][]uuid.UUID{}
	for k, v := range s.accessRequests {
		requests[k] = slices.Clone(v)
	}
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.rows, s.accessRequests = rows, requests
	}
}

func (s *FakeStore) NewOrg(*testing.T) uuid.UUID { return uuid.New() }

func (s *FakeStore) NewPamProject(*testing.T, uuid.UUID) string { return uuid.NewString() }

func (s *FakeStore) NewUser(_ *testing.T, orgID uuid.UUID, active bool) uuid.UUID {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := uuid.New()
	s.users[id] = user{email: id.String() + "@test.local", username: id.String() + "@test.local"}
	s.setOrgMember(orgID, id, active)
	return id
}

func (s *FakeStore) NewIdentity(_ *testing.T, orgID uuid.UUID, active bool) uuid.UUID {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := uuid.New()
	s.setOrgMember(orgID, id, active)
	return id
}

func (s *FakeStore) setOrgMember(orgID, id uuid.UUID, active bool) {
	if s.orgMembers[orgID] == nil {
		s.orgMembers[orgID] = map[uuid.UUID]bool{}
	}
	s.orgMembers[orgID][id] = active
}

// NewGroup creates a group in the org holding the given users and identities.
func (s *FakeStore) NewGroup(_ *testing.T, orgID uuid.UUID, active bool, userIDs, identityIDs []uuid.UUID) uuid.UUID {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := uuid.New()
	if s.orgGroups[orgID] == nil {
		s.orgGroups[orgID] = map[uuid.UUID]bool{}
	}
	s.orgGroups[orgID][id] = active
	s.groupUsers[id], s.groupIdents[id] = slices.Clone(userIDs), slices.Clone(identityIDs)
	return id
}

func (s *FakeStore) AddAccessRequest(_ *testing.T, projectID string, userID uuid.UUID) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.accessRequests[projectID] = append(s.accessRequests[projectID], userID)
}

func (s *FakeStore) AccessRequests(_ *testing.T, projectID string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.accessRequests[projectID])
}

func (s *FakeStore) find(projectID string, resource *models.Resource, subject models.Subject) *row {
	for _, r := range s.rows {
		if r.projectID == projectID && r.Subject == subject && sameResource(r.resource, resource) {
			return r
		}
	}
	return nil
}

func sameResource(a, b *models.Resource) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func (s *FakeStore) byID(id uuid.UUID) *row {
	for _, r := range s.rows {
		if r.ID == id {
			return r
		}
	}
	return nil
}

func (s *FakeStore) list(projectID string, resource *models.Resource) []models.Member {
	out := []models.Member{}
	for _, r := range s.rows {
		if r.projectID != projectID || !sameResource(r.resource, resource) {
			continue
		}
		m := models.Member{Membership: r.Membership}
		m.Grants = slices.Clone(r.Grants)
		if u, ok := s.users[r.Subject.ID]; ok && r.Subject.Kind == models.KindUser {
			m.Email, m.Username = &u.email, &u.username
		}
		out = append(out, m)
	}
	return out
}

func (s *FakeStore) ListProjectMembers(_ context.Context, projectID string) ([]models.Member, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.list(projectID, nil), nil
}

func (s *FakeStore) ListResourceMembers(_ context.Context, projectID string, r models.Resource) ([]models.Member, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.list(projectID, &r), nil
}

func clone(r *row) *models.Membership {
	if r == nil {
		return nil
	}
	m := r.Membership
	m.Grants = slices.Clone(r.Grants)
	return &m
}

func (s *FakeStore) FindProjectMembership(_ context.Context, projectID string, subject models.Subject) (*models.Membership, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return clone(s.find(projectID, nil, subject)), nil
}

func (s *FakeStore) FindResourceMembership(_ context.Context, projectID string, r models.Resource, subject models.Subject) (*models.Membership, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return clone(s.find(projectID, &r, subject)), nil
}

func (s *FakeStore) Create(_ context.Context, in store.NewMembership) (*models.Membership, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.clock = s.clock.Add(time.Millisecond)
	r := &row{Membership: models.Membership{ID: uuid.New(), Subject: in.Subject, IsActive: true, CreatedAt: s.clock},
		orgID: in.OrgID, projectID: in.ProjectID}
	if in.Resource != nil {
		res := *in.Resource
		r.resource = &res
	}
	s.rows = append(s.rows, r)
	return clone(r), nil
}

func (s *FakeStore) AddRole(_ context.Context, membershipID uuid.UUID, role string, temporary *models.TemporaryGrant) (models.Grant, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	g := models.Grant{Role: role}
	if temporary != nil {
		end := temporary.EndsAt
		g.IsTemporary, g.EndsAt = true, &end
	}
	if r := s.byID(membershipID); r != nil {
		r.Grants = append(r.Grants, g)
	}
	return g, nil
}

func (s *FakeStore) SetRole(_ context.Context, membershipID uuid.UUID, role string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.byID(membershipID)
	if r == nil {
		return nil
	}
	if len(r.Grants) == 0 {
		r.Grants = []models.Grant{{Role: role}}
	}
	for i := range r.Grants {
		r.Grants[i].Role = role
	}
	return nil
}

func (s *FakeStore) Lock(context.Context, uuid.UUID) error { return nil }

func (s *FakeStore) Delete(_ context.Context, membershipID uuid.UUID) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rows = slices.DeleteFunc(s.rows, func(r *row) bool { return r.ID == membershipID })
	return nil
}

func (s *FakeStore) DeleteResourceMembershipsOf(_ context.Context, projectID string, subject models.Subject) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rows = slices.DeleteFunc(s.rows, func(r *row) bool {
		return r.resource != nil && r.projectID == projectID && r.Subject == subject
	})
	return nil
}

func (s *FakeStore) DeleteLapsedResourceMembers(_ context.Context, res models.Resource, now time.Time) ([]models.Subject, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []models.Subject{}
	s.rows = slices.DeleteFunc(s.rows, func(r *row) bool {
		lapsed := r.resource != nil && *r.resource == res && !r.LiveAt(now)
		if lapsed {
			out = append(out, r.Subject)
		}
		return lapsed
	})
	return out, nil
}

func (s *FakeStore) CountLiveResourceMembers(_ context.Context, res models.Resource, now time.Time) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, r := range s.rows {
		if r.resource != nil && *r.resource == res && r.LiveAt(now) {
			n++
		}
	}
	return n, nil
}

func (s *FakeStore) LiveProjectAdmins(_ context.Context, projectID string, excluded uuid.UUID, now time.Time) (int, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	others, among := 0, 0
	for _, r := range s.rows {
		if r.resource != nil || r.projectID != projectID || !r.IsActive {
			continue
		}
		if !slices.ContainsFunc(r.Grants, func(g models.Grant) bool { return g.Role == "admin" && g.LiveAt(now) }) {
			continue
		}
		if r.ID == excluded {
			among++
		} else {
			others++
		}
	}
	return others, among, nil
}

func (s *FakeStore) DeleteAccessRequests(_ context.Context, projectID string, userID uuid.UUID) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.accessRequests[projectID] = slices.DeleteFunc(s.accessRequests[projectID], func(id uuid.UUID) bool { return id == userID })
	return nil
}

func (s *FakeStore) activeViaGroup(orgID, id uuid.UUID, members map[uuid.UUID][]uuid.UUID) bool {
	for groupID, active := range s.orgGroups[orgID] {
		if active && slices.Contains(members[groupID], id) {
			return true
		}
	}
	return false
}

func (s *FakeStore) ActiveOrgAccess(_ context.Context, orgID uuid.UUID, userIDs, identityIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[uuid.UUID]bool{}
	check := func(ids []uuid.UUID, groups map[uuid.UUID][]uuid.UUID) {
		for _, id := range ids {
			active, direct := s.orgMembers[orgID][id]
			if direct && active || !direct && s.activeViaGroup(orgID, id, groups) {
				out[id] = true
			}
		}
	}
	check(userIDs, s.groupUsers)
	check(identityIDs, s.groupIdents)
	return out, nil
}

func (s *FakeStore) GroupInOrg(_ context.Context, orgID, groupID uuid.UUID) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.orgGroups[orgID][groupID], nil
}

func (s *FakeStore) GroupMembers(_ context.Context, groupID uuid.UUID) ([]uuid.UUID, []uuid.UUID, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	users, identities := slices.Clone(s.groupUsers[groupID]), slices.Clone(s.groupIdents[groupID])
	slices.SortFunc(users, func(a, b uuid.UUID) int { return compare(a, b) })
	slices.SortFunc(identities, func(a, b uuid.UUID) int { return compare(a, b) })
	if users == nil {
		users = []uuid.UUID{}
	}
	if identities == nil {
		identities = []uuid.UUID{}
	}
	return users, identities, nil
}

func compare(a, b uuid.UUID) int {
	switch {
	case a.String() < b.String():
		return -1
	case a.String() > b.String():
		return 1
	}
	return 0
}
