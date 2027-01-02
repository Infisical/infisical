// Package grouptest holds the in-memory group store and the contract every group store meets.
package grouptest

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/store"
)

type fakeGroup struct {
	id          uuid.UUID
	ownerOrg    uuid.UUID
	name        string
	created     time.Time
	orgs        map[uuid.UUID]bool
	users       map[uuid.UUID]time.Time
	idents      map[uuid.UUID]time.Time
	projects    map[string]time.Time
	roles       map[string][]models.MembershipRole
	memberships map[string]*access.Membership
}

type fakeUser struct {
	id        uuid.UUID
	orgID     uuid.UUID
	firstName string
	username  string
}

type fakeIdentity struct {
	id    uuid.UUID
	orgID uuid.UUID
	name  string
}

type fakeProject struct {
	id    string
	orgID uuid.UUID
	name  string
}

// FakeStore is an in-memory store.Store. Its seed methods satisfy Fixtures.
type FakeStore struct {
	mu         sync.Mutex
	clock      time.Time
	groups     map[uuid.UUID]*fakeGroup
	users      []fakeUser
	identities []fakeIdentity
	projects   []fakeProject
}

var (
	_ store.Store = (*FakeStore)(nil)
	_ Fixtures    = (*FakeStore)(nil)
)

func NewFakeStore() *FakeStore {
	return &FakeStore{groups: map[uuid.UUID]*fakeGroup{}, clock: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
}

func (f *FakeStore) tick() time.Time {
	f.clock = f.clock.Add(time.Second)
	return f.clock
}

func (f *FakeStore) NewOrg() uuid.UUID { return uuid.New() }

func (f *FakeStore) NewGroup(orgID uuid.UUID, name string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	g := &fakeGroup{
		id: uuid.New(), ownerOrg: orgID, name: name, created: f.tick(), orgs: map[uuid.UUID]bool{orgID: true},
		users: map[uuid.UUID]time.Time{}, idents: map[uuid.UUID]time.Time{}, projects: map[string]time.Time{}, roles: map[string][]models.MembershipRole{},
		memberships: map[string]*access.Membership{},
	}
	f.groups[g.id] = g
	return g.id
}

func (f *FakeStore) LinkGroupToOrg(groupID, orgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groups[groupID].orgs[orgID] = true
}

func (f *FakeStore) NewUser(orgID uuid.UUID, firstName string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	u := fakeUser{id: uuid.New(), orgID: orgID, firstName: firstName, username: strings.ToLower(firstName) + "@example.com"}
	f.users = append(f.users, u)
	return u.id
}

func (f *FakeStore) NewIdentity(orgID uuid.UUID, name string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	i := fakeIdentity{id: uuid.New(), orgID: orgID, name: name}
	f.identities = append(f.identities, i)
	return i.id
}

func (f *FakeStore) NewProject(orgID uuid.UUID, name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := fakeProject{id: uuid.NewString(), orgID: orgID, name: name}
	f.projects = append(f.projects, p)
	return p.id
}

func (f *FakeStore) AddUserToGroup(groupID, userID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groups[groupID].users[userID] = f.tick()
}

func (f *FakeStore) AddIdentityToGroup(groupID, identityID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groups[groupID].idents[identityID] = f.tick()
}

func (f *FakeStore) AddGroupToProject(groupID uuid.UUID, projectID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groups[groupID].projects[projectID] = f.tick()
}

func (f *FakeStore) FindInOrg(_ context.Context, orgID, groupID uuid.UUID) (*models.OrgGroup, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	g, ok := f.groups[groupID]
	if !ok || !g.orgs[orgID] {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return &models.OrgGroup{ID: g.id, Name: g.name, Slug: g.name, OwnerOrgID: g.ownerOrg, CreatedAt: g.created, UpdatedAt: g.created}, nil
}

func (f *FakeStore) ListOrgLinks(_ context.Context, groupID, ownerOrgID uuid.UUID) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var names []string
	if g := f.groups[groupID]; g != nil {
		for orgID := range g.orgs {
			if orgID != ownerOrgID {
				names = append(names, orgID.String())
			}
		}
	}
	slices.Sort(names)
	return names, nil
}

func (f *FakeStore) ListGroupActors(_ context.Context, groupID uuid.UUID) ([]models.GroupActor, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.GroupActor{}
	if g := f.groups[groupID]; g != nil {
		for id := range g.users {
			out = append(out, models.GroupActor{ID: id})
		}
		for id := range g.idents {
			out = append(out, models.GroupActor{ID: id, Identity: true})
		}
	}
	slices.SortFunc(out, func(a, b models.GroupActor) int {
		if a.Identity != b.Identity {
			if a.Identity {
				return 1
			}
			return -1
		}
		return strings.Compare(a.ID.String(), b.ID.String())
	})
	return out, nil
}

func (f *FakeStore) DeleteOwnedGroup(_ context.Context, groupID, orgID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if g := f.groups[groupID]; g != nil && g.ownerOrg == orgID {
		delete(f.groups, groupID)
		return true, nil
	}
	return false, nil
}

func (f *FakeStore) DeleteOrgGroupMemberships(_ context.Context, groupID, orgID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if g := f.groups[groupID]; g != nil {
		delete(g.orgs, orgID)
		for _, project := range f.projects {
			if project.orgID == orgID {
				delete(g.projects, project.id)
				delete(g.roles, project.id)
				delete(g.memberships, project.id)
			}
		}
	}
	return nil
}

func (f *FakeStore) FilterIdentitiesWithoutOrgAccess(_ context.Context, orgID uuid.UUID, ids []uuid.UUID) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var lost []uuid.UUID
	for _, id := range ids {
		if f.hasDirectOrgIdentity(orgID, id) {
			continue
		}
		viaGroup := false
		for _, g := range f.groups {
			if _, assigned := g.idents[id]; assigned && g.orgs[orgID] {
				viaGroup = true
				break
			}
		}
		if !viaGroup {
			lost = append(lost, id)
		}
	}
	slices.SortFunc(lost, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	return lost, nil
}

func (f *FakeStore) FindOrgGroupWithRoles(ctx context.Context, orgID, groupID uuid.UUID) (*models.OrgGroup, []string, error) {
	group, err := f.FindInOrg(ctx, orgID, groupID)
	if err != nil || group == nil {
		return group, nil, err
	}
	return group, []string{"member"}, nil
}

func (f *FakeStore) HasDirectOrgIdentity(_ context.Context, orgID, identityID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.hasDirectOrgIdentity(orgID, identityID), nil
}

func (f *FakeStore) hasDirectOrgIdentity(orgID, identityID uuid.UUID) bool {
	for _, identity := range f.identities {
		if identity.id == identityID && identity.orgID == orgID {
			return true
		}
	}
	return false
}

func (f *FakeStore) ChangesIdentityOrgAccess(_ context.Context, groupID, identityID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if group := f.groups[groupID]; group != nil {
		for orgID := range group.orgs {
			if !f.hasDirectOrgIdentity(orgID, identityID) {
				return true, nil
			}
		}
	}
	return false, nil
}

func (f *FakeStore) InsertIdentityMember(groupID, identityID uuid.UUID) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	group := f.groups[groupID]
	if group == nil {
		return false
	}
	if _, exists := group.idents[identityID]; exists {
		return false
	}
	group.idents[identityID] = f.tick()
	return true
}

func (f *FakeStore) DeleteIdentityMember(groupID, identityID uuid.UUID) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if group := f.groups[groupID]; group != nil {
		if _, exists := group.idents[identityID]; exists {
			delete(group.idents, identityID)
			return true
		}
	}
	return false
}

func (f *FakeStore) ListAvailableGroups(_ context.Context, orgID, rootOrgID uuid.UUID) ([]models.AvailableGroup, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.AvailableGroup{}
	if orgID == rootOrgID {
		return out, nil
	}
	for _, g := range f.groups {
		if g.orgs[rootOrgID] && !g.orgs[orgID] {
			out = append(out, models.AvailableGroup{ID: g.id, Name: g.name, Slug: g.name})
		}
	}
	return out, nil
}

func matches(search string, fields ...string) bool {
	return search == "" || strings.Contains(strings.ToLower(strings.Join(fields, " ")), strings.ToLower(search))
}

func joined(at time.Time, ok bool) *time.Time {
	if !ok {
		return nil
	}
	return &at
}

// page returns the window of rows and the total before paging; a zero limit means no limit.
func page[T any](rows []T, offset, limit int) (window []T, total int) {
	total = len(rows)
	if offset > total {
		offset = total
	}
	rows = rows[offset:]
	if limit > 0 && limit < len(rows) {
		rows = rows[:limit]
	}
	return rows, total
}

func (f *FakeStore) ListPossibleUsers(_ context.Context, q *store.UsersQuery) ([]models.PossibleUser, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	g := f.groups[q.GroupID]
	out := make([]models.PossibleUser, 0, len(f.users))
	for _, u := range f.users {
		at, member := time.Time{}, false
		if g != nil {
			at, member = g.users[u.id]
		}
		switch {
		case u.orgID != q.OrgID,
			q.Search != "" && !matches(q.Search, u.firstName, u.username),
			q.Search == "" && !matches(q.Username, u.username),
			q.Filter == models.UserFilterExistingMembers && !member,
			q.Filter == models.UserFilterNonMembers && member:
			continue
		}
		first := u.firstName
		out = append(out, models.PossibleUser{ID: u.id, Username: u.username, FirstName: &first, IsPartOfGroup: member, JoinedGroupAt: joined(at, member)})
	}
	slices.SortFunc(out, func(a, b models.PossibleUser) int { return cmp.Compare(*a.FirstName, *b.FirstName) })
	rows, total := page(out, q.Offset, q.Limit)
	return rows, total, nil
}

func (f *FakeStore) ListPossibleMachineIdentities(_ context.Context, q *store.MachineIdentitiesQuery) ([]models.PossibleMachineIdentity, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	g := f.groups[q.GroupID]
	out := make([]models.PossibleMachineIdentity, 0, len(f.identities))
	for _, i := range f.identities {
		at, member := time.Time{}, false
		if g != nil {
			at, member = g.idents[i.id]
		}
		switch {
		case i.orgID != q.OrgID, !matches(q.Search, i.name),
			q.Filter == models.MachineIdentityFilterAssigned && !member,
			q.Filter == models.MachineIdentityFilterNonAssigned && member:
			continue
		}
		out = append(out, models.PossibleMachineIdentity{ID: i.id, Name: i.name, IsPartOfGroup: member, JoinedGroupAt: joined(at, member)})
	}
	slices.SortFunc(out, func(a, b models.PossibleMachineIdentity) int { return cmp.Compare(a.Name, b.Name) })
	rows, total := page(out, q.Offset, q.Limit)
	return rows, total, nil
}

func (f *FakeStore) ListMembers(_ context.Context, q *store.MembersQuery) ([]models.Member, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	g := f.groups[q.GroupID]
	type sortable struct {
		name   string
		member models.Member
	}
	var rows []sortable
	wants := func(kind models.MemberType) bool {
		return len(q.MemberTypes) == 0 || slices.Contains(q.MemberTypes, kind)
	}
	if g != nil && wants(models.MemberTypeUser) {
		for _, u := range f.users {
			at, member := g.users[u.id]
			if u.orgID != q.OrgID || !member || !matches(q.Search, u.firstName, u.username) {
				continue
			}
			first := u.firstName
			rows = append(rows, sortable{strings.ToLower(u.firstName), models.Member{
				ID: u.id.String(), Type: models.MemberTypeUser, JoinedGroupAt: &at, Username: u.username, FirstName: &first,
			}})
		}
	}
	if g != nil && wants(models.MemberTypeMachineIdentity) {
		for _, i := range f.identities {
			at, member := g.idents[i.id]
			if i.orgID != q.OrgID || !member || !matches(q.Search, i.name) {
				continue
			}
			rows = append(rows, sortable{strings.ToLower(i.name), models.Member{
				ID: i.id.String(), Type: models.MemberTypeMachineIdentity, JoinedGroupAt: &at, IdentityName: i.name,
			}})
		}
	}
	slices.SortFunc(rows, func(a, b sortable) int {
		if q.Descending {
			return cmp.Compare(b.name, a.name)
		}
		return cmp.Compare(a.name, b.name)
	})
	out := make([]models.Member, len(rows))
	for i, r := range rows {
		out[i] = r.member
	}
	paged, total := page(out, q.Offset, q.Limit)
	return paged, total, nil
}

func (f *FakeStore) ListProjects(_ context.Context, q *store.ProjectsQuery) ([]models.Project, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	g := f.groups[q.GroupID]
	out := make([]models.Project, 0, len(f.projects))
	for _, p := range f.projects {
		at, assigned := time.Time{}, false
		if g != nil {
			at, assigned = g.projects[p.id]
		}
		switch {
		case p.orgID != q.OrgID, !matches(q.Search, p.name),
			q.Filter == models.ProjectFilterAssigned && !assigned,
			q.Filter == models.ProjectFilterUnassigned && assigned:
			continue
		}
		out = append(out, models.Project{ID: p.id, Name: p.name, Slug: p.name, Type: "secret-manager", JoinedGroupAt: joined(at, assigned)})
	}
	slices.SortFunc(out, func(a, b models.Project) int {
		if q.Descending {
			return cmp.Compare(strings.ToLower(b.Name), strings.ToLower(a.Name))
		}
		return cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	rows, total := page(out, q.Offset, q.Limit)
	return rows, total, nil
}

func (f *FakeStore) GrantProjectRole(groupID uuid.UUID, projectID, role string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.grantRole(groupID, projectID, &models.MembershipRole{Role: role})
}

func (f *FakeStore) GrantCustomProjectRole(groupID uuid.UUID, projectID, slug string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.grantRole(groupID, projectID, &models.MembershipRole{Role: "custom", CustomRoleSlug: &slug, CustomRoleName: &slug})
}

func (f *FakeStore) grantRole(groupID uuid.UUID, projectID string, role *models.MembershipRole) {
	role.ID = uuid.New()
	role.CreatedAt = f.tick()
	role.UpdatedAt = role.CreatedAt
	g := f.groups[groupID]
	g.roles[projectID] = append(g.roles[projectID], *role)
}

// membershipID is stable per group and project, so a listing and a lookup agree.
func membershipID(groupID uuid.UUID, projectID string) uuid.UUID {
	return uuid.NewSHA1(groupID, []byte(projectID))
}

func (f *FakeStore) projectInOrg(orgID uuid.UUID, projectID string) bool {
	return slices.ContainsFunc(f.projects, func(p fakeProject) bool { return p.id == projectID && p.orgID == orgID })
}

func (f *FakeStore) projectMembership(g *fakeGroup, projectID string) *models.ProjectMembership {
	joinedAt, ok := g.projects[projectID]
	if !ok || len(g.roles[projectID]) == 0 {
		return nil
	}
	id := membershipID(g.id, projectID)
	if m := g.memberships[projectID]; m != nil {
		id = m.ID()
	}
	return &models.ProjectMembership{
		ID: id, ProjectID: projectID, CreatedAt: joinedAt, UpdatedAt: joinedAt,
		Group: models.MembershipGroup{ID: g.id, Name: g.name, Slug: g.name, OwnerOrgID: g.ownerOrg},
		Roles: slices.Clone(g.roles[projectID]),
	}
}

func (f *FakeStore) ListProjectMemberships(_ context.Context, orgID uuid.UUID, projectID string) ([]models.ProjectMembership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.ProjectMembership{}
	if !f.projectInOrg(orgID, projectID) {
		return out, nil
	}
	for _, g := range f.groups {
		if m := f.projectMembership(g, projectID); m != nil {
			out = append(out, *m)
		}
	}
	slices.SortFunc(out, func(a, b models.ProjectMembership) int {
		return cmp.Or(cmp.Compare(strings.ToLower(a.Group.Name), strings.ToLower(b.Group.Name)), cmp.Compare(a.ID.String(), b.ID.String()))
	})
	return out, nil
}

func (f *FakeStore) FindProjectMembership(_ context.Context, orgID uuid.UUID, projectID string, groupID uuid.UUID) (*models.ProjectMembership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	g, ok := f.groups[groupID]
	if !ok || !f.projectInOrg(orgID, projectID) {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return f.projectMembership(g, projectID), nil
}
