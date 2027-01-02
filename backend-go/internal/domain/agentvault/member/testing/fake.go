// Package membertest holds the in-memory member store and the contract every Store must pass.
package membertest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/domain/agentvault/member/store"
)

type projectMember struct {
	id        string
	orgID     string
	projectID string
	member    models.Member
}

// FakeStore is an in-memory Store. Org actors are active and reached directly.
type FakeStore struct {
	mu        sync.Mutex
	orgActors map[string][]models.Actor
	members   []projectMember
	// Grants and PersonalValues are keyed by project, then by actor key.
	Grants         map[string]map[string]int
	PersonalValues map[string]map[string]int
	AccessRequests map[string]map[string]bool
	Deactivated    map[string]bool
	// IdentityProject is the project an identity is scoped to.
	IdentityProject map[string]string
	// ResourceGrants holds, per resource, the actors granted it themselves.
	ResourceGrants map[string]map[string]bool
	// DelegationSubjects holds, per delegation, the actors it names.
	DelegationSubjects map[string]map[string]bool
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{orgActors: map[string][]models.Actor{}, Grants: map[string]map[string]int{},
		PersonalValues: map[string]map[string]int{}, AccessRequests: map[string]map[string]bool{}, Deactivated: map[string]bool{},
		IdentityProject: map[string]string{}, ResourceGrants: map[string]map[string]bool{},
		DelegationSubjects: map[string]map[string]bool{}}
}

func (f *FakeStore) Scope(TB) (string, string) { return uuid.NewString(), uuid.NewString() }

func (f *FakeStore) OrgActor(_ TB, orgID string, t models.Type, name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	actor := models.Actor{Type: t, ID: uuid.NewString()}
	if t == models.TypeUser {
		email := name
		actor.Username, actor.Email = name, &email
	} else {
		actor.Name = name
	}
	if t == models.TypeMachineIdentity {
		actor.OrgID = &orgID
	}
	f.orgActors[orgID] = append(f.orgActors[orgID], actor)
	return actor.ID
}

func (f *FakeStore) AddToProject(_ TB, orgID, projectID, actorID, role string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, a := range f.orgActors[orgID] {
		if a.ID == actorID {
			f.members = append(f.members, projectMember{id: uuid.NewString(), orgID: orgID, projectID: projectID,
				member: models.Member{Actor: a, Role: role, IsActive: true, AddedAt: time.Now()}})
		}
	}
}

// GrantOn records a grant the actor holds on one resource.
func (f *FakeStore) GrantOn(_ TB, _, _, _, resourceID, actorID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ResourceGrants[resourceID] == nil {
		f.ResourceGrants[resourceID] = map[string]bool{}
	}
	f.ResourceGrants[resourceID][actorID] = true
}

// NameInDelegation gives the identity a selected delegation naming the subject, and returns the delegation.
func (f *FakeStore) NameInDelegation(_ TB, _, _, _, subjectID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.DelegationSubjects[id] = map[string]bool{subjectID: true}
	return id
}

func displayName(a models.Actor) string {
	if a.Type == models.TypeUser {
		return a.Username
	}
	return a.Name
}

func matches(a models.Actor, types []models.Type, search string) bool {
	typeOK := false
	for _, t := range types {
		typeOK = typeOK || t == a.Type
	}
	if !typeOK {
		return false
	}
	term := strings.ToLower(search)
	fields := []string{displayName(a)}
	if a.Email != nil {
		fields = append(fields, *a.Email)
	}
	for _, field := range fields {
		if strings.Contains(strings.ToLower(field), term) {
			return true
		}
	}
	return false
}

func page[T any](items []T, f store.ListFilter) []T {
	start := min(f.Offset, len(items))
	return items[start:min(start+f.Limit, len(items))]
}

func (f *FakeStore) ListMembers(_ context.Context, filter store.ListFilter) ([]models.Member, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Member{}
	for _, m := range f.members {
		excluded := (filter.ExcludeGrantOn != nil && f.ResourceGrants[filter.ExcludeGrantOn.ResourceID][m.member.ID]) ||
			f.DelegationSubjects[filter.ExcludeDelegationID][m.member.ID]
		if m.projectID == filter.ProjectID && !excluded && matches(m.member.Actor, filter.Types, filter.Search) {
			out = append(out, m.member)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return displayName(out[i].Actor) < displayName(out[j].Actor) })
	return page(out, filter), len(out), nil
}

func (f *FakeStore) ListAvailable(_ context.Context, filter store.ListFilter) ([]models.Actor, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	member := map[string]bool{}
	for _, m := range f.members {
		if m.projectID == filter.ProjectID {
			member[m.member.ID] = true
		}
	}
	out := []models.Actor{}
	for _, a := range f.orgActors[filter.OrgID] {
		if !member[a.ID] && matches(a, filter.Types, filter.Search) {
			out = append(out, a)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return displayName(out[i]) < displayName(out[j]) })
	return page(out, filter), len(out), nil
}
