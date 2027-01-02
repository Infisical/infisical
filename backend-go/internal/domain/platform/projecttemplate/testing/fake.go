// Package projecttemplatetest provides the in-memory Store and the contract every Store must pass.
package projecttemplatetest

import (
	"context"
	"slices"
	"strings"
	"sync"

	"github.com/google/uuid"

	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/domain/platform/projecttemplate/models"
	"github.com/infisical/api/internal/domain/platform/projecttemplate/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeStore is an in-memory store.Store. Org users, groups and identities are seeded with the Add* methods.
type FakeStore struct {
	mu         sync.Mutex
	templates  map[uuid.UUID]models.Record
	order      []uuid.UUID
	members    map[uuid.UUID]models.Members
	orgUsers   map[uuid.UUID][]models.UserMember
	orgGroups  map[uuid.UUID][]models.GroupMember
	identities map[uuid.UUID]models.IdentityMember
	identOrg   map[uuid.UUID]uuid.UUID
	subOrgs    map[uuid.UUID]uuid.UUID
	failWrites bool
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		templates: map[uuid.UUID]models.Record{}, members: map[uuid.UUID]models.Members{},
		orgUsers: map[uuid.UUID][]models.UserMember{}, orgGroups: map[uuid.UUID][]models.GroupMember{},
		identities: map[uuid.UUID]models.IdentityMember{}, identOrg: map[uuid.UUID]uuid.UUID{}, subOrgs: map[uuid.UUID]uuid.UUID{},
	}
}

// AddOrgUser seeds an org user membership.
func (f *FakeStore) AddOrgUser(orgID uuid.UUID, username string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.orgUsers[orgID] = append(f.orgUsers[orgID], models.UserMember{MembershipID: id, Username: username})
	return id
}

// AddOrgGroup seeds a group.
func (f *FakeStore) AddOrgGroup(orgID uuid.UUID, slug string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.orgGroups[orgID] = append(f.orgGroups[orgID], models.GroupMember{GroupID: id, GroupSlug: slug})
	return id
}

// AddOrgIdentity seeds an identity.
func (f *FakeStore) AddOrgIdentity(orgID uuid.UUID, name string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.identities[id] = models.IdentityMember{IdentityID: id, IdentityName: name}
	f.identOrg[id] = orgID
	return id
}

// AddSubOrg records a sub-organization of a root org.
func (f *FakeStore) AddSubOrg(rootOrgID, subOrgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.subOrgs[subOrgID] = rootOrgID
}

// FailWrites makes ReplaceMembers fail, to test that nothing is stored.
func (f *FakeStore) FailWrites() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failWrites = true
}

// Snapshot is for pgtx.NewInMemoryRunner: it returns a restore func putting the state back.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	templates := map[uuid.UUID]models.Record{}
	for k, v := range f.templates {
		templates[k] = v
	}
	members := map[uuid.UUID]models.Members{}
	for k, v := range f.members {
		members[k] = v
	}
	order := slices.Clone(f.order)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.templates, f.members, f.order = templates, members, order
	}
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r, ok := f.templates[id]; ok {
		return models.Restore(r), nil
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) FindByName(_ context.Context, orgID uuid.UUID, name string) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, id := range f.order {
		if r := f.templates[id]; r.OrgID == orgID && r.Name == name {
			return models.Restore(r), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) ListByOrg(_ context.Context, orgID uuid.UUID, typ projectmodels.Type) ([]*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []*models.Template{}
	for _, id := range f.order {
		if r := f.templates[id]; r.OrgID == orgID && (typ == "" || r.Type == typ) {
			out = append(out, models.Restore(r))
		}
	}
	return out, nil
}

func (f *FakeStore) CountByTypeInOrgTree(_ context.Context, rootOrgID uuid.UUID, typ projectmodels.Type) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, r := range f.templates {
		if r.Type == typ && (r.OrgID == rootOrgID || f.subOrgs[r.OrgID] == rootOrgID) {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) FindMembers(_ context.Context, templateID uuid.UUID, _ pgtx.ReadFrom) (models.Members, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := f.members[templateID]
	out := models.Members{Users: []models.UserMember{}, Groups: []models.GroupMember{}, Identities: []models.IdentityMember{}}
	out.Users = append(out.Users, m.Users...)
	out.Groups = append(out.Groups, m.Groups...)
	out.Identities = append(out.Identities, m.Identities...)
	return out, nil
}

func (f *FakeStore) Insert(_ context.Context, t *models.Template) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := t.Record()
	f.templates[rec.ID] = rec
	f.order = append(f.order, rec.ID)
	return models.Restore(rec), nil
}

func (f *FakeStore) Save(_ context.Context, t *models.Template) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := t.Record()
	old, ok := f.templates[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	rec.OrgID, rec.CreatedAt = old.OrgID, old.CreatedAt
	f.templates[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) ReplaceMembers(_ context.Context, templateID uuid.UUID, w models.MemberWrites) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failWrites {
		return errFailWrites
	}
	m := f.members[templateID]
	if w.Users != nil {
		m.Users = nil
		for _, u := range w.Users {
			for _, list := range f.orgUsers {
				for _, known := range list {
					if known.MembershipID == u.MembershipID {
						u.Username = known.Username
					}
				}
			}
			m.Users = append(m.Users, u)
		}
	}
	if w.Groups != nil {
		m.Groups = nil
		for _, g := range w.Groups {
			for _, list := range f.orgGroups {
				for _, known := range list {
					if known.GroupID == g.GroupID {
						g.GroupSlug = known.GroupSlug
					}
				}
			}
			m.Groups = append(m.Groups, g)
		}
	}
	if w.Identities != nil {
		m.Identities = nil
		for _, i := range w.Identities {
			i.IdentityName = f.identities[i.IdentityID].IdentityName
			m.Identities = append(m.Identities, i)
		}
	}
	f.members[templateID] = m
	return nil
}

func (f *FakeStore) DeleteByID(_ context.Context, id uuid.UUID) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.templates[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	delete(f.templates, id)
	delete(f.members, id)
	f.order = slices.DeleteFunc(f.order, func(x uuid.UUID) bool { return x == id })
	return models.Restore(r), nil
}

func (f *FakeStore) FindOrgUserMemberships(_ context.Context, orgID uuid.UUID, usernames []string) ([]models.UserMember, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.UserMember{}
	for _, u := range f.orgUsers[orgID] {
		if slices.ContainsFunc(usernames, func(n string) bool { return strings.EqualFold(n, u.Username) }) {
			out = append(out, u)
		}
	}
	return out, nil
}

func (f *FakeStore) FindOrgGroups(_ context.Context, orgID uuid.UUID, slugs []string) ([]models.GroupMember, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.GroupMember{}
	for _, g := range f.orgGroups[orgID] {
		if slices.Contains(slugs, g.GroupSlug) {
			out = append(out, g)
		}
	}
	return out, nil
}

func (f *FakeStore) FindOrgIdentities(_ context.Context, orgID uuid.UUID, ids []uuid.UUID) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []uuid.UUID{}
	for _, id := range ids {
		if org, ok := f.identOrg[id]; ok && org == orgID {
			out = append(out, id)
		}
	}
	return out, nil
}
