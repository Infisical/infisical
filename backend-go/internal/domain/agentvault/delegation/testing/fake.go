// Package delegationtest holds the in-memory delegation store and the contract every Store must pass.
package delegationtest

import (
	"context"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/delegation/models"
	"github.com/infisical/api/internal/domain/agentvault/delegation/store"
)

type membership struct {
	models.Membership
	projectID string
	role      string
}

type delegation struct {
	models.Row
	projectID, identityID, membershipID string
	createdAt, updatedAt                time.Time
}

type subject struct {
	id, delegationID, membershipID string
	createdAt                      time.Time
}

type grant struct {
	projectID, resourceType, resourceID, groupID string
}

// FakeStore is an in-memory Store. Every role is live.
type FakeStore struct {
	mu          sync.Mutex
	names       map[string]string
	emails      map[string]*string
	memberships []membership
	userGroups  map[string][]string
	delegations []delegation
	subjects    []subject
	bundles     map[string][]models.Item
	services    map[string][]models.Item
	links       map[string][]string
	grants      []grant
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{names: map[string]string{}, emails: map[string]*string{}, userGroups: map[string][]string{},
		bundles: map[string][]models.Item{}, services: map[string][]models.Item{}, links: map[string][]string{}}
}

// Snapshot returns a function restoring the delegations and subjects, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	delegations, subjects := slices.Clone(f.delegations), slices.Clone(f.subjects)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.delegations, f.subjects = delegations, subjects
	}
}

func (f *FakeStore) Scope(TB) (string, string) { return uuid.NewString(), uuid.NewString() }

func (f *FakeStore) Actor(_ TB, _ string, kind Kind, name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.names[id] = name
	if kind == KindUser {
		email := name
		f.emails[id] = &email
	}
	return id
}

func (f *FakeStore) AddToProject(_ TB, _, projectID string, kind Kind, actorID, role string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := membership{Membership: models.Membership{ID: uuid.NewString()}, projectID: projectID, role: role}
	id := actorID
	switch kind {
	case KindUser:
		m.UserID = &id
	case KindGroup:
		m.GroupID = &id
	case KindIdentity:
		m.IdentityID = &id
	}
	f.memberships = append(f.memberships, m)
}

func (f *FakeStore) AddToGroup(_ TB, groupID, userID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.userGroups[userID] = append(f.userGroups[userID], groupID)
}

func (f *FakeStore) Bundle(_ TB, projectID, name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.bundles[projectID] = append(f.bundles[projectID], models.Item{ID: id, Name: name})
	return id
}

func (f *FakeStore) Service(_ TB, projectID, name, bundleID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.services[projectID] = append(f.services[projectID], models.Item{ID: id, Name: name})
	if bundleID != "" {
		f.links[id] = append(f.links[id], bundleID)
	}
	return id
}

func (f *FakeStore) GrantGroup(_ TB, _, projectID, resourceType, resourceID, groupID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.grants = append(f.grants, grant{projectID: projectID, resourceType: resourceType, resourceID: resourceID, groupID: groupID})
}

func (f *FakeStore) membershipOf(id string) (membership, bool) {
	for _, m := range f.memberships {
		if m.ID == id {
			return m, true
		}
	}
	return membership{}, false
}

func (f *FakeStore) namesSomeone(d delegation) bool {
	return d.Scope == models.ScopeAllMembers || slices.ContainsFunc(f.subjects, func(s subject) bool { return s.delegationID == d.ID })
}

func (f *FakeStore) view(d delegation) models.View {
	v := models.View{ID: d.ID, MachineIdentity: models.MachineIdentity{ID: d.identityID, Name: f.names[d.identityID]},
		Scope: d.Scope, Users: []models.User{}, Groups: []models.Group{}, CreatedAt: d.createdAt, UpdatedAt: d.updatedAt}
	for _, s := range f.subjects {
		if s.delegationID != d.ID {
			continue
		}
		m, _ := f.membershipOf(s.membershipID)
		switch {
		case m.UserID != nil:
			v.Users = append(v.Users, models.User{ID: *m.UserID, Username: f.names[*m.UserID], Email: f.emails[*m.UserID], AddedAt: s.createdAt})
		case m.GroupID != nil:
			v.Groups = append(v.Groups, models.Group{ID: *m.GroupID, Name: f.names[*m.GroupID], AddedAt: s.createdAt})
		}
	}
	sort.SliceStable(v.Users, func(i, j int) bool { return v.Users[i].Username < v.Users[j].Username })
	sort.SliceStable(v.Groups, func(i, j int) bool { return v.Groups[i].Name < v.Groups[j].Name })
	return v
}

func (f *FakeStore) FindViews(_ context.Context, projectID string, identityIDs []string, page store.Page) ([]models.View, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	views := []models.View{}
	for _, d := range f.delegations {
		if d.projectID == projectID && (identityIDs == nil || slices.Contains(identityIDs, d.identityID)) && f.namesSomeone(d) {
			views = append(views, f.view(d))
		}
	}
	sort.SliceStable(views, func(i, j int) bool { return views[i].MachineIdentity.Name < views[j].MachineIdentity.Name })
	total := len(views)
	start := min(page.Offset, total)
	end := total
	if page.Limit > 0 {
		end = min(start+page.Limit, total)
	}
	return views[start:end], total, nil
}

func (f *FakeStore) find(projectID, identityID string) *delegation {
	for i := range f.delegations {
		if f.delegations[i].projectID == projectID && f.delegations[i].identityID == identityID {
			return &f.delegations[i]
		}
	}
	return nil
}

func (f *FakeStore) FindForIdentity(_ context.Context, projectID, identityID string) (*models.Row, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if d := f.find(projectID, identityID); d != nil && f.namesSomeone(*d) {
		row := d.Row
		return &row, nil
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) IdentityMembershipID(_ context.Context, projectID, identityID string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.memberships {
		if m.projectID == projectID && m.IdentityID != nil && *m.IdentityID == identityID {
			return m.ID, nil
		}
	}
	return "", nil
}

func (f *FakeStore) Catalog(_ context.Context, projectID string) (*models.Catalog, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	byName := func(items []models.Item) []models.Item {
		out := slices.Clone(items)
		sort.SliceStable(out, func(i, j int) bool { return out[i].Name < out[j].Name })
		return out
	}
	c := &models.Catalog{Bundles: byName(f.bundles[projectID]), Services: byName(f.services[projectID]), Skills: []models.Item{},
		ServiceBundles: map[string][]string{}, SkillBundles: map[string][]string{}}
	for _, s := range c.Services {
		c.ServiceBundles[s.ID] = slices.Clone(f.links[s.ID])
	}
	if c.Bundles == nil {
		c.Bundles = []models.Item{}
	}
	if c.Services == nil {
		c.Services = []models.Item{}
	}
	return c, nil
}

func (f *FakeStore) GroupReaches(_ context.Context, projectID string, groupIDs []string) (map[string]avmodels.Reach, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]avmodels.Reach{}
	for _, id := range groupIDs {
		i := slices.IndexFunc(f.memberships, func(m membership) bool {
			return m.projectID == projectID && m.GroupID != nil && *m.GroupID == id
		})
		switch {
		case i < 0:
			out[id] = avmodels.HeldGrants(nil, nil)
		case slices.Contains(avmodels.RolesReachingEveryBundle, f.memberships[i].role):
			out[id] = avmodels.EverythingReach()
		default:
			var held []avmodels.ResourceGrant
			for _, g := range f.grants {
				if g.projectID == projectID && g.groupID == id {
					held = append(held, avmodels.ResourceGrant{ResourceType: g.resourceType, ResourceID: g.resourceID, IsActive: true})
				}
			}
			out[id] = avmodels.HeldGrants(held, nil)
		}
	}
	return out, nil
}

func (f *FakeStore) LockMemberships(_ context.Context, projectID, identityID string, userIDs, groupIDs []string) ([]models.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Membership{}
	for _, m := range f.memberships {
		if m.projectID != projectID {
			continue
		}
		if (m.IdentityID != nil && *m.IdentityID == identityID) || (m.UserID != nil && slices.Contains(userIDs, *m.UserID)) ||
			(m.GroupID != nil && slices.Contains(groupIDs, *m.GroupID)) {
			out = append(out, m.Membership)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func (f *FakeStore) UsersInProjectThroughGroup(_ context.Context, projectID string, userIDs []string) (map[string]bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]bool{}
	for _, user := range userIDs {
		for _, group := range f.userGroups[user] {
			if slices.ContainsFunc(f.memberships, func(m membership) bool {
				return m.projectID == projectID && m.GroupID != nil && *m.GroupID == group
			}) {
				out[user] = true
			}
		}
	}
	return out, nil
}

func (f *FakeStore) LockForIdentity(_ context.Context, projectID, identityID string) (*models.Row, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if d := f.find(projectID, identityID); d != nil {
		row := d.Row
		return &row, nil
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) DeleteIfNamesNoOne(_ context.Context, projectID, identityID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.delegations = slices.DeleteFunc(f.delegations, func(d delegation) bool {
		return d.projectID == projectID && d.identityID == identityID && !f.namesSomeone(d)
	})
	return nil
}

func (f *FakeStore) UpsertScope(_ context.Context, projectID, identityID, membershipID string, scope models.Scope) (*models.Row, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if d := f.find(projectID, identityID); d != nil {
		d.Scope = scope
		row := d.Row
		return &row, nil
	}
	now := time.Now()
	d := delegation{Row: models.Row{ID: uuid.NewString(), Scope: scope}, projectID: projectID, identityID: identityID,
		membershipID: membershipID, createdAt: now, updatedAt: now}
	f.delegations = append(f.delegations, d)
	return &d.Row, nil
}

func (f *FakeStore) InsertSelectedIfMissing(ctx context.Context, projectID, identityID, membershipID string) error {
	f.mu.Lock()
	exists := f.find(projectID, identityID) != nil
	f.mu.Unlock()
	if exists {
		return nil
	}
	_, err := f.UpsertScope(ctx, projectID, identityID, membershipID, models.ScopeSelected)
	return err
}

func (f *FakeStore) SubjectMembershipIDs(_ context.Context, delegationID string) (map[string]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]string{}
	for _, s := range f.subjects {
		if s.delegationID == delegationID {
			out[s.id] = s.membershipID
		}
	}
	return out, nil
}

func (f *FakeStore) DeleteSubjects(_ context.Context, subjectIDs []string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.subjects = slices.DeleteFunc(f.subjects, func(s subject) bool { return slices.Contains(subjectIDs, s.id) })
	return nil
}

func (f *FakeStore) InsertSubjects(_ context.Context, delegationID string, membershipIDs []string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	added := 0
	for _, id := range membershipIDs {
		if slices.ContainsFunc(f.subjects, func(s subject) bool { return s.delegationID == delegationID && s.membershipID == id }) {
			continue
		}
		f.subjects = append(f.subjects, subject{id: uuid.NewString(), delegationID: delegationID, membershipID: id, createdAt: time.Now()})
		added++
	}
	return added, nil
}

func (f *FakeStore) RemoveSubjectsByActors(_ context.Context, delegationID string, userIDs, groupIDs []string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	before := len(f.subjects)
	f.subjects = slices.DeleteFunc(f.subjects, func(s subject) bool {
		m, _ := f.membershipOf(s.membershipID)
		return s.delegationID == delegationID &&
			((m.UserID != nil && slices.Contains(userIDs, *m.UserID)) || (m.GroupID != nil && slices.Contains(groupIDs, *m.GroupID)))
	})
	return before - len(f.subjects), nil
}

func (f *FakeStore) MarkChanged(_ context.Context, delegationID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.delegations {
		if f.delegations[i].ID == delegationID {
			f.delegations[i].updatedAt = time.Now()
		}
	}
	return nil
}

func (f *FakeStore) Delete(_ context.Context, delegationID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	before := len(f.delegations)
	f.delegations = slices.DeleteFunc(f.delegations, func(d delegation) bool { return d.ID == delegationID })
	f.subjects = slices.DeleteFunc(f.subjects, func(s subject) bool { return s.delegationID == delegationID })
	return len(f.delegations) < before, nil
}
