// Package accessapprovalrequesttest holds the in-memory access request store and its contract.
package accessapprovalrequesttest

import (
	"context"
	"encoding/json"
	"slices"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/store"
)

type FakeStore struct {
	mu          sync.Mutex
	requests    []*models.Request
	grants      []models.Grant
	approvals   []models.Approval
	privileges  []models.Privilege
	members     []models.GroupMember
	users       []models.User
	memberships map[string][]models.OrgMembership
}

func NewFakeStore() *FakeStore { return &FakeStore{memberships: map[string][]models.OrgMembership{}} }

var _ store.Store = (*FakeStore)(nil)

// Seed adds a request; Grant and PrivilegeID on it are ignored, add them with AddGrant and AddPrivilege.
func (f *FakeStore) Seed(r models.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r.Grant, r.PrivilegeID = nil, nil
	f.requests = append(f.requests, &r)
}

func (f *FakeStore) AddGrant(g models.Grant) {
	f.mu.Lock()
	f.grants = append(f.grants, g)
	f.mu.Unlock()
}
func (f *FakeStore) AddApproval(a models.Approval) {
	f.mu.Lock()
	f.approvals = append(f.approvals, a)
	f.mu.Unlock()
}
func (f *FakeStore) AddPrivilege(p models.Privilege) {
	f.mu.Lock()
	f.privileges = append(f.privileges, p)
	f.mu.Unlock()
}
func (f *FakeStore) AddGroupMember(m models.GroupMember) {
	f.mu.Lock()
	f.members = append(f.members, m)
	f.mu.Unlock()
}
func (f *FakeStore) AddUser(u models.User) { f.mu.Lock(); f.users = append(f.users, u); f.mu.Unlock() }
func (f *FakeStore) AddOrgMembership(orgID string, m models.OrgMembership) {
	f.mu.Lock()
	f.memberships[orgID] = append(f.memberships[orgID], m)
	f.mu.Unlock()
}

// Update changes a seeded request in place, the way the approvals domain would.
func (f *FakeStore) Update(id string, change func(*models.Request)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.requests {
		if r.ID == id {
			change(r)
		}
	}
}

func (f *FakeStore) grantsFor(ids []string) []models.Grant {
	var out []models.Grant
	for _, g := range f.grants {
		if g.RequestID != nil && slices.Contains(ids, *g.RequestID) {
			out = append(out, g)
		}
	}
	slices.SortStableFunc(out, func(a, b models.Grant) int { return timeOf(b.CreatedAt).Compare(timeOf(a.CreatedAt)) })
	return out
}

func timeOf(t *time.Time) time.Time {
	if t == nil {
		return time.Time{}
	}
	return *t
}

func (f *FakeStore) FindByID(_ context.Context, id string) (*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.requests {
		if r.ID != id {
			continue
		}
		out := *r
		if grants := f.grantsFor([]string{id}); len(grants) > 0 {
			g := grants[0]
			out.Grant = &g
			for _, p := range f.privileges {
				if p.GrantID == g.ID {
					pid := p.ID
					out.PrivilegeID = &pid
					break
				}
			}
		}
		return &out, nil
	}
	return nil, nil
}

func envSlugOf(raw json.RawMessage) string {
	var v struct {
		RequestData struct {
			Permissions [][]json.RawMessage `json:"permissions"`
		} `json:"requestData"`
	}
	if json.Unmarshal(raw, &v) != nil || len(v.RequestData.Permissions) == 0 || len(v.RequestData.Permissions[0]) < 3 {
		return ""
	}
	var conditions struct {
		Environment string `json:"environment"`
	}
	_ = json.Unmarshal(v.RequestData.Permissions[0][2], &conditions)
	return conditions.Environment
}

func (f *FakeStore) Find(_ context.Context, filter store.Filter) ([]*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*models.Request
	for _, r := range f.requests {
		switch {
		case r.ProjectID != filter.ProjectID:
		case filter.PolicyID != nil && (r.PolicyID == nil || *r.PolicyID != *filter.PolicyID):
		case filter.RequesterID != nil && (r.RequesterID == nil || *r.RequesterID != *filter.RequesterID):
		case filter.EnvSlug != nil && envSlugOf(r.RequestData) != *filter.EnvSlug:
		default:
			c := *r
			out = append(out, &c)
		}
	}
	slices.SortStableFunc(out, func(a, b *models.Request) int { return b.CreatedAt.Compare(a.CreatedAt) })
	return out, nil
}

func (f *FakeStore) FindPending(_ context.Context, policyID, requesterID string) ([]*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	var out []*models.Request
	for _, r := range f.requests {
		if r.PolicyID != nil && *r.PolicyID == policyID && r.RequesterID != nil && *r.RequesterID == requesterID &&
			r.Status == string(models.StatusPending) && (r.ExpiresAt == nil || r.ExpiresAt.After(now)) {
			c := *r
			out = append(out, &c)
		}
	}
	return out, nil
}

func (f *FakeStore) GrantsByRequestIDs(_ context.Context, ids []string) ([]models.Grant, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.grantsFor(ids), nil
}

func (f *FakeStore) ApprovalsByRequestIDs(_ context.Context, ids []string) ([]models.Approval, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.Approval
	for _, a := range f.approvals {
		if slices.Contains(ids, a.RequestID) {
			out = append(out, a)
		}
	}
	slices.SortStableFunc(out, func(a, b models.Approval) int { return timeOf(a.CreatedAt).Compare(timeOf(b.CreatedAt)) })
	return out, nil
}

func (f *FakeStore) PrivilegesByGrantIDs(_ context.Context, ids []string) ([]models.Privilege, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.Privilege
	for _, p := range f.privileges {
		if slices.Contains(ids, p.GrantID) {
			out = append(out, p)
		}
	}
	return out, nil
}

func (f *FakeStore) GroupMembers(_ context.Context, ids []string) ([]models.GroupMember, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.GroupMember
	for _, m := range f.members {
		if slices.Contains(ids, m.GroupID) {
			out = append(out, m)
		}
	}
	return out, nil
}

func (f *FakeStore) UsersByIDs(_ context.Context, ids []string) ([]models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.User
	for _, u := range f.users {
		if slices.Contains(ids, u.ID) {
			out = append(out, u)
		}
	}
	return out, nil
}

func (f *FakeStore) OrgMemberships(_ context.Context, orgID string, ids []string) ([]models.OrgMembership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.OrgMembership
	for _, m := range f.memberships[orgID] {
		if slices.Contains(ids, m.UserID) {
			out = append(out, m)
		}
	}
	return out, nil
}

// RevokeGrant marks an active grant revoked and drops its privilege, reporting whether it was active.
func (f *FakeStore) RevokeGrant(grantID, revokedByUserID string, at time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.grants {
		g := &f.grants[i]
		if g.ID != grantID || !g.IsActive() {
			continue
		}
		g.Status, g.RevokedByUserID, g.RevokedAt = "revoked", &revokedByUserID, &at
		privileges := f.privileges[:0]
		for _, p := range f.privileges {
			if p.GrantID != grantID {
				privileges = append(privileges, p)
			}
		}
		f.privileges = privileges
		return true
	}
	return false
}
