// Package granttest holds the in-memory grant store and the contract every Store must pass.
package granttest

import (
	"context"
	"maps"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/grant/models"
	"github.com/infisical/api/internal/domain/agentvault/grant/store"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
)

type target struct {
	kind      models.Kind
	projectID string
	name      string
}

type grant struct {
	models.Grant
	projectID  string
	kind       models.Kind
	resourceID string
}

// FakeStore is an in-memory Store. Every project role is live.
type FakeStore struct {
	mu      sync.Mutex
	actors  map[string]member.Actor
	targets map[string]target
	// roles maps a project to its members' keys and roles.
	roles map[string]map[string]string
	// groups maps a user's or identity's key to the groups it is in.
	groups  map[string][]string
	bundles map[string][]models.NamedRef
	// bundleHolders maps a bundle to the keys granted it.
	bundleHolders map[string][]string
	grants        []grant
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{actors: map[string]member.Actor{}, targets: map[string]target{}, roles: map[string]map[string]string{},
		groups: map[string][]string{}, bundles: map[string][]models.NamedRef{}, bundleHolders: map[string][]string{}}
}

// Snapshot returns a function restoring the grants, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	grants := slices.Clone(f.grants)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.grants = grants
	}
}

// Holders lists the keys of the actors granted a resource.
func (f *FakeStore) Holders(resourceID string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []string{}
	for _, g := range f.grants {
		if g.resourceID == resourceID {
			out = append(out, g.Actor.Key())
		}
	}
	return out
}

func (f *FakeStore) Scope(TB) (string, string) { return uuid.NewString(), uuid.NewString() }

func (f *FakeStore) OrgActor(_ TB, _ string, kind member.Type, name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	a := member.Actor{Type: kind, ID: uuid.NewString()}
	if kind == member.TypeUser {
		email := name
		a.Username, a.Email = name, &email
	} else {
		a.Name = name
	}
	f.actors[member.Ref{Type: kind, ID: a.ID}.Key()] = a
	return a.ID
}

func (f *FakeStore) ref(id string) member.Ref {
	for _, a := range f.actors {
		if a.ID == id {
			return member.Ref{Type: a.Type, ID: id}
		}
	}
	return member.Ref{}
}

func (f *FakeStore) AddToProject(_ TB, _, projectID, actorID, role string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.roles[projectID] == nil {
		f.roles[projectID] = map[string]string{}
	}
	f.roles[projectID][f.ref(actorID).Key()] = role
}

func (f *FakeStore) AddToGroup(_ TB, groupID, actorID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := f.ref(actorID).Key()
	f.groups[key] = append(f.groups[key], groupID)
}

func (f *FakeStore) Resource(_ TB, projectID string, kind models.Kind, name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.targets[id] = target{kind: kind, projectID: projectID, name: name}
	return id
}

func (f *FakeStore) Bundle(_ TB, _ string, name, resourceID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.bundles[resourceID] = append(f.bundles[resourceID], models.NamedRef{ID: id, Name: name})
	sort.SliceStable(f.bundles[resourceID], func(i, j int) bool { return f.bundles[resourceID][i].Name < f.bundles[resourceID][j].Name })
	return id
}

func (f *FakeStore) GrantBundle(_ TB, _, _, bundleID, actorID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bundleHolders[bundleID] = append(f.bundleHolders[bundleID], f.ref(actorID).Key())
}

func (f *FakeStore) find(kind models.Kind, projectID, id string) (target, bool) {
	t, ok := f.targets[strings.ToLower(id)]
	return t, ok && t.kind == kind && t.projectID == projectID
}

func (f *FakeStore) FindTarget(_ context.Context, kind models.Kind, projectID, id string) (*models.Target, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	t, ok := f.find(kind, projectID, id)
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return &models.Target{ID: strings.ToLower(id), Name: t.name}, nil
}

func (f *FakeStore) LockTarget(_ context.Context, kind models.Kind, projectID, id string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.find(kind, projectID, id)
	return ok, nil
}

func (f *FakeStore) ListGrantees(_ context.Context, filter store.ListFilter) ([]models.Grantee, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Grantee{}
	term := strings.ToLower(filter.Search)
	for _, g := range f.grants {
		a := f.actors[g.Actor.Key()]
		if g.projectID != filter.ProjectID || g.kind != filter.Kind || g.resourceID != filter.ResourceID ||
			(filter.Type != nil && a.Type != *filter.Type) {
			continue
		}
		name := a.Name + " " + a.Username
		if a.Email != nil {
			name += " " + *a.Email
		}
		if strings.Contains(strings.ToLower(name), term) {
			out = append(out, models.Grantee{Actor: a, GrantedAt: g.CreatedAt})
		}
	}
	total := len(out)
	start := min(filter.Offset, total)
	return out[start:min(start+filter.Limit, total)], total, nil
}

func (f *FakeStore) AccessFacts(_ context.Context, kind models.Kind, projectID, resourceID string, actors []member.Ref) (*models.AccessFacts, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	facts := &models.AccessFacts{Bundles: slices.Clone(f.bundles[resourceID]), BundleHolders: maps.Clone(f.bundleHolders),
		MemberGroups: map[string][]string{}, GroupNames: map[string]string{}}
	for _, a := range actors {
		facts.MemberGroups[a.Key()] = slices.Clone(f.groups[a.Key()])
	}
	for key, role := range f.roles[projectID] {
		if ref := strings.SplitN(key, ":", 2); ref[0] == string(member.TypeGroup) {
			facts.LiveGroupIDs = append(facts.LiveGroupIDs, ref[1])
		}
		if role == member.RoleAdmin {
			facts.AdminKeys = append(facts.AdminKeys, key)
		}
	}
	for _, a := range f.actors {
		if a.Type == member.TypeGroup {
			facts.GroupNames[a.ID] = a.Name
		}
	}
	for _, g := range f.grants {
		if g.projectID == projectID && g.kind == kind && g.resourceID == resourceID && g.Actor.Type == member.TypeGroup {
			facts.ItemGroupIDs = append(facts.ItemGroupIDs, g.Actor.ID)
		}
	}
	return facts, nil
}

func (f *FakeStore) ProjectMembers(_ context.Context, projectID string, actors []member.Ref) (map[string]bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]bool{}
	for _, a := range actors {
		if _, ok := f.roles[projectID][a.Key()]; ok {
			out[a.Key()] = true
		}
	}
	return out, nil
}

func (f *FakeStore) InProjectThroughGroup(_ context.Context, projectID string, actor member.Ref) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, id := range f.groups[actor.Key()] {
		if _, ok := f.roles[projectID][member.Ref{Type: member.TypeGroup, ID: id}.Key()]; ok {
			return true, nil
		}
	}
	return false, nil
}

func (f *FakeStore) LockProjectMemberships(ctx context.Context, projectID string, actors []member.Ref) (map[string]bool, error) {
	return f.ProjectMembers(ctx, projectID, actors)
}

func (f *FakeStore) FindGrants(_ context.Context, kind models.Kind, projectID, resourceID string, actors []member.Ref) ([]models.Grant, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Grant{}
	for _, g := range f.grants {
		if g.projectID == projectID && g.kind == kind && g.resourceID == resourceID && (actors == nil || slices.Contains(actors, g.Actor)) {
			out = append(out, g.Grant)
		}
	}
	return out, nil
}

func (f *FakeStore) CreateGrants(_ context.Context, _, projectID string, kind models.Kind, resourceID string, actors []member.Ref) ([]models.Grant, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Grant{}
	for _, a := range actors {
		for _, g := range f.grants {
			if g.projectID == projectID && g.kind == kind && g.resourceID == resourceID && g.Actor == a {
				return nil, store.ErrAlreadyGranted
			}
		}
		g := grant{Grant: models.Grant{MembershipID: uuid.NewString(), Actor: a, CreatedAt: time.Now()},
			projectID: projectID, kind: kind, resourceID: resourceID}
		f.grants = append(f.grants, g)
		out = append(out, g.Grant)
	}
	return out, nil
}

func (f *FakeStore) DeleteGrants(_ context.Context, membershipIDs []string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.grants = slices.DeleteFunc(f.grants, func(g grant) bool { return slices.Contains(membershipIDs, g.MembershipID) })
	return nil
}
