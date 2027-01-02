// Package identitylistingtest holds an in-memory Store and the contract both stores must meet.
package identitylistingtest

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identitylisting/models"
)

type FakeStore struct {
	mu          sync.Mutex
	memberships []models.Membership
}

func NewFakeStore() *FakeStore { return &FakeStore{} }

func (f *FakeStore) Add(m models.Membership) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.memberships = append(f.memberships, m)
}

func (f *FakeStore) ListScopeMemberships(_ context.Context, q models.ScopeQuery) ([]models.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Membership{}
	for _, m := range f.memberships {
		if m.OrgID != q.OrgID || (q.IdentityID != nil && m.IdentityID != *q.IdentityID) {
			continue
		}
		inScope := (q.IncludeOrg && m.Scope == models.ScopeOrganization) ||
			(m.Scope == models.ScopeProject && (q.AllProjects || (m.ProjectID != nil && slices.Contains(q.ProjectIDs, *m.ProjectID))))
		if inScope {
			m.Roles = slices.Clone(m.Roles)
			out = append(out, m)
		}
	}
	return out, nil
}

func (f *FakeStore) ListOrgLogins(_ context.Context, orgIDs, identityIDs []uuid.UUID) ([]models.Login, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Login{}
	for _, m := range f.memberships {
		if m.Scope == models.ScopeOrganization && m.LastLoginTime != nil && slices.Contains(orgIDs, m.OrgID) &&
			slices.Contains(identityIDs, m.IdentityID) {
			out = append(out, models.Login{IdentityID: m.IdentityID, OrgID: m.OrgID, Time: *m.LastLoginTime, AuthMethod: m.LastLoginAuthMethod})
		}
	}
	return out, nil
}

// FakeSeeder writes fixtures straight into a FakeStore.
type FakeSeeder struct{ Store *FakeStore }

func (s FakeSeeder) NewOrg(*testing.T) uuid.UUID                 { return uuid.New() }
func (s FakeSeeder) NewProject(*testing.T, uuid.UUID) string     { return uuid.NewString() }
func (s FakeSeeder) NewIdentity(*testing.T, uuid.UUID) uuid.UUID { return uuid.New() }

func (s FakeSeeder) AddMembership(_ *testing.T, m Membership) uuid.UUID {
	id := uuid.New()
	now := time.Now()
	row := models.Membership{ID: id, Scope: models.ScopeOrganization, OrgID: m.OrgID, ProjectID: m.ProjectID,
		IdentityID: m.IdentityID, LastLoginTime: m.LastLoginTime, LastLoginAuthMethod: m.LastLoginAuthMethod,
		CreatedAt: now, UpdatedAt: now}
	if m.ProjectID != nil {
		row.Scope = models.ScopeProject
	}
	for _, role := range m.Roles {
		row.Roles = append(row.Roles, models.Role{ID: uuid.New(), Role: role, CreatedAt: now, UpdatedAt: now})
	}
	s.Store.Add(row)
	return id
}
