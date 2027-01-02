// Package orgmemberstest has the in-memory member store and the contract every member store passes.
package orgmemberstest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
	"github.com/infisical/api/internal/domain/platform/orgmembers/store"
)

// FakeStore serves rows seeded with its Add methods; it keeps no ghost users.
type FakeStore struct {
	mu          sync.Mutex
	members     []models.MemberDetail
	projects    map[store.ActorKind]map[uuid.UUID][]models.Project
	memberships map[uuid.UUID][]projectMembership
	groupAccess map[uuid.UUID][]models.GroupUserAccess
	groups      map[uuid.UUID][]models.OrgGroup
	available   map[uuid.UUID][]models.User
}

type projectMembership struct {
	orgID uuid.UUID
	models.ProjectMembership
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{projects: map[store.ActorKind]map[uuid.UUID][]models.Project{
		store.ActorUser: {}, store.ActorIdentity: {},
	}, memberships: map[uuid.UUID][]projectMembership{}, groupAccess: map[uuid.UUID][]models.GroupUserAccess{},
		groups: map[uuid.UUID][]models.OrgGroup{}, available: map[uuid.UUID][]models.User{}}
}

func (f *FakeStore) AddMember(m models.MemberDetail) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if m.Metadata == nil {
		m.Metadata = []models.MetadataEntry{}
	}
	f.members = append(f.members, m)
}

func (f *FakeStore) AddProject(kind store.ActorKind, actorID uuid.UUID, p models.Project) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.projects[kind][actorID] = append(f.projects[kind][actorID], p)
}

func (f *FakeStore) AddProjectMembership(orgID uuid.UUID, pm models.ProjectMembership) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.memberships[pm.User.ID] = append(f.memberships[pm.User.ID], projectMembership{orgID: orgID, ProjectMembership: pm})
}

func (f *FakeStore) ListMembers(_ context.Context, orgID uuid.UUID) ([]models.Member, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	members := []models.Member{}
	for _, m := range f.members {
		if m.OrgID == orgID {
			members = append(members, m.Member)
		}
	}
	name := func(p *string) string {
		if p == nil {
			return "\uffff"
		}
		return *p
	}
	sort.SliceStable(members, func(i, j int) bool {
		a, b := members[i].User, members[j].User
		if name(a.FirstName) != name(b.FirstName) {
			return name(a.FirstName) < name(b.FirstName)
		}
		return name(a.LastName) < name(b.LastName)
	})
	return members, nil
}

func (f *FakeStore) FindMember(_ context.Context, id uuid.UUID) (*models.MemberDetail, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.members {
		if m.ID == id {
			found := m
			return &found, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) ListActorProjects(_ context.Context, kind store.ActorKind, actorID, orgID uuid.UUID) ([]models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	projects := []models.Project{}
	for _, p := range f.projects[kind][actorID] {
		if p.OrgID == orgID {
			projects = append(projects, p)
		}
	}
	sort.SliceStable(projects, func(i, j int) bool {
		return strings.ToLower(projects[i].Name) < strings.ToLower(projects[j].Name)
	})
	return projects, nil
}

func (f *FakeStore) ListProjectMemberships(_ context.Context, q models.ProjectMembershipQuery) (models.ProjectMembershipPage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	matched := []models.ProjectMembership{}
	for _, pm := range f.memberships[q.UserID] {
		if pm.orgID != q.OrgID || len(pm.Roles) == 0 ||
			(q.ExcludeProjectType != "" && pm.ProjectType == q.ExcludeProjectType) ||
			!strings.Contains(strings.ToLower(pm.ProjectName), strings.ToLower(q.Search)) {
			continue
		}
		matched = append(matched, pm.ProjectMembership)
	}
	sort.SliceStable(matched, func(i, j int) bool {
		a, b := strings.ToLower(matched[i].ProjectName), strings.ToLower(matched[j].ProjectName)
		if a == b {
			return matched[i].ID.String() < matched[j].ID.String()
		}
		return (a < b) != q.Descending
	})
	total := len(matched)
	start := min(q.Offset, total)
	end := total
	if q.Limit != nil {
		end = min(start+*q.Limit, total)
	}
	return models.ProjectMembershipPage{Memberships: append([]models.ProjectMembership{}, matched[start:end]...), TotalCount: total}, nil
}

func (f *FakeStore) AddGroupUserAccess(orgID uuid.UUID, access models.GroupUserAccess) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groupAccess[orgID] = append(f.groupAccess[orgID], access)
}

func (f *FakeStore) AddGroup(g models.OrgGroup) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groups[g.OrgID] = append(f.groups[g.OrgID], g)
}

// AddAvailableUser records a root-organization user the sub-organization orgID has no membership for.
func (f *FakeStore) AddAvailableUser(orgID uuid.UUID, u models.User) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.available[orgID] = append(f.available[orgID], u)
}

func (f *FakeStore) ListGroupUserAccess(_ context.Context, orgID uuid.UUID, _ time.Time) ([]models.GroupUserAccess, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.GroupUserAccess{}, f.groupAccess[orgID]...), nil
}

func (f *FakeStore) ListGroups(_ context.Context, orgID uuid.UUID) ([]models.OrgGroup, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.OrgGroup{}, f.groups[orgID]...), nil
}

func (f *FakeStore) ListAvailableUsers(_ context.Context, orgID uuid.UUID) ([]models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.User{}, f.available[orgID]...), nil
}
