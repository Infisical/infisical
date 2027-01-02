package codesigningtest

import (
	"context"
	"maps"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
)

// FakeUser is a user row the fake reads details from.
type FakeUser struct {
	ID        uuid.UUID
	FirstName *string
	LastName  *string
	Email     *string
	Username  string
}

// FakeIdentity is an identity row the fake reads details from.
type FakeIdentity struct {
	ID         uuid.UUID
	Name       string
	AuthMethod *string
}

// FakeGroup is a group row the fake reads details from.
type FakeGroup struct {
	ID   uuid.UUID
	Name string
	Slug string
}

type fakeMember struct {
	member    models.Member
	projectID string
}

type orgRow struct {
	orgID  uuid.UUID
	ref    models.MemberRef
	active bool
}

type projectRow struct {
	projectID string
	ref       models.MemberRef
}

type fakeDirectory struct {
	members      []fakeMember
	users        map[uuid.UUID]FakeUser
	identities   map[uuid.UUID]FakeIdentity
	groups       map[uuid.UUID]FakeGroup
	orgRows      []orgRow
	projectRows  []projectRow
	groupMembers map[models.MemberKind][]models.GroupMember
	// LockedActors records the actors whose org access lock was taken.
	lockedActors []uuid.UUID
}

func newFakeDirectory() fakeDirectory {
	return fakeDirectory{
		users: map[uuid.UUID]FakeUser{}, identities: map[uuid.UUID]FakeIdentity{}, groups: map[uuid.UUID]FakeGroup{},
		groupMembers: map[models.MemberKind][]models.GroupMember{},
	}
}

func (d *fakeDirectory) clone() fakeDirectory {
	c := newFakeDirectory()
	c.members = append(c.members, d.members...)
	for k, v := range d.users {
		c.users[k] = v
	}
	for k, v := range d.identities {
		c.identities[k] = v
	}
	for k, v := range d.groups {
		c.groups[k] = v
	}
	c.orgRows = append(c.orgRows, d.orgRows...)
	c.projectRows = append(c.projectRows, d.projectRows...)
	for k, v := range d.groupMembers {
		c.groupMembers[k] = append([]models.GroupMember(nil), v...)
	}
	c.lockedActors = append(c.lockedActors, d.lockedActors...)
	return c
}

func (f *FakeStore) SeedUser(u FakeUser) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dir.users[u.ID] = u
}

func (f *FakeStore) SeedIdentity(i FakeIdentity) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dir.identities[i.ID] = i
}

func (f *FakeStore) SeedGroup(g FakeGroup) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dir.groups[g.ID] = g
}

// SeedOrgMembership gives the principal a direct organization membership.
func (f *FakeStore) SeedOrgMembership(orgID uuid.UUID, ref models.MemberRef, active bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dir.orgRows = append(f.dir.orgRows, orgRow{orgID: orgID, ref: ref, active: active})
}

// SeedProjectMembership gives the principal a direct project membership.
func (f *FakeStore) SeedProjectMembership(projectID string, ref models.MemberRef) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dir.projectRows = append(f.dir.projectRows, projectRow{projectID: projectID, ref: ref})
}

// SeedGroupMember puts a user or identity in a group.
func (f *FakeStore) SeedGroupMember(kind models.MemberKind, groupID, memberID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dir.groupMembers[kind] = append(f.dir.groupMembers[kind], models.GroupMember{GroupID: groupID, MemberID: memberID})
}

// SeedMember adds a signer membership with the given role, which may be a custom or empty one.
func (f *FakeStore) SeedMember(projectID string, signerID uuid.UUID, ref models.MemberRef, role string) models.Member {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := newMember(signerID, ref, role, time.Now())
	f.dir.members = append(f.dir.members, fakeMember{member: m, projectID: projectID})
	return m
}

// LockedActors returns the actors whose org access lock was taken.
func (f *FakeStore) LockedActors() []uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]uuid.UUID(nil), f.dir.lockedActors...)
}

func newMember(signerID uuid.UUID, ref models.MemberRef, role string, now time.Time) models.Member {
	id := ref.ID
	m := models.Member{MembershipID: uuid.New(), SignerID: signerID, Role: role, CreatedAt: now, UpdatedAt: now}
	switch ref.Kind {
	case models.MemberUser:
		m.ActorUserID = &id
	case models.MemberIdentity:
		m.ActorIdentityID = &id
	case models.MemberGroup:
		m.ActorGroupID = &id
	}
	return m
}

func memberRef(m *models.Member) models.MemberRef {
	switch m.Kind() {
	case models.MemberUser:
		return models.MemberRef{Kind: models.MemberUser, ID: *m.ActorUserID}
	case models.MemberIdentity:
		return models.MemberRef{Kind: models.MemberIdentity, ID: *m.ActorIdentityID}
	default:
		return models.MemberRef{Kind: models.MemberGroup, ID: *m.ActorGroupID}
	}
}

func (f *FakeStore) details(m *models.Member) *models.MemberDetails {
	ref := memberRef(m)
	switch ref.Kind {
	case models.MemberUser:
		if u, ok := f.dir.users[ref.ID]; ok {
			return models.UserDetails(u.FirstName, u.LastName, u.Email, u.Username)
		}
	case models.MemberIdentity:
		if i, ok := f.dir.identities[ref.ID]; ok {
			name := i.Name
			return &models.MemberDetails{Name: &name, AuthMethod: i.AuthMethod}
		}
	case models.MemberGroup:
		if g, ok := f.dir.groups[ref.ID]; ok {
			name, slug := g.Name, g.Slug
			return &models.MemberDetails{Name: &name, Slug: &slug}
		}
	}
	return nil
}

func (f *FakeStore) ListMembers(_ context.Context, projectID string, signerID uuid.UUID) ([]models.Member, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Member{}
	for _, fm := range f.dir.members {
		if fm.projectID == projectID && fm.member.SignerID == signerID {
			m := fm.member
			m.Details = f.details(&m)
			out = append(out, m)
		}
	}
	models.SortMembers(out)
	return out, nil
}

func (f *FakeStore) FindMember(ctx context.Context, projectID string, signerID uuid.UUID, ref models.MemberRef) (*models.Member, error) {
	members, _ := f.ListMembers(ctx, projectID, signerID)
	for i := range members {
		if memberRef(&members[i]) == ref {
			return &members[i], nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}

func (f *FakeStore) HasProjectMembership(_ context.Context, projectID string, ref models.MemberRef) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, row := range f.dir.projectRows {
		if row.projectID == projectID && row.ref == ref {
			return true, nil
		}
	}
	return false, nil
}

func (f *FakeStore) ProjectUserMembers(ctx context.Context, projectID string, userIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	out := map[uuid.UUID]bool{}
	for _, id := range userIDs {
		if ok, _ := f.HasProjectMembership(ctx, projectID, models.MemberRef{Kind: models.MemberUser, ID: id}); ok {
			out[id] = true
		}
	}
	return out, nil
}

func (f *FakeStore) UserIDsByUsername(_ context.Context, usernames []string) (map[string]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]uuid.UUID{}
	for _, name := range usernames {
		for _, u := range f.dir.users {
			if u.Username == name {
				out[name] = u.ID
			}
		}
	}
	return out, nil
}

func (f *FakeStore) OrgPresence(_ context.Context, orgID uuid.UUID, ref models.MemberRef) (models.OrgPresence, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var presence models.OrgPresence
	for _, row := range f.dir.orgRows {
		if row.orgID == orgID && row.ref == ref {
			presence.HasRow, presence.RowActive, presence.ActiveAccess = true, row.active, row.active
			return presence, nil
		}
	}
	if ref.Kind == models.MemberGroup {
		return presence, nil
	}
	for _, gm := range f.dir.groupMembers[ref.Kind] {
		if gm.MemberID != ref.ID {
			continue
		}
		for _, row := range f.dir.orgRows {
			if row.orgID == orgID && row.active && row.ref == (models.MemberRef{Kind: models.MemberGroup, ID: gm.GroupID}) {
				presence.ActiveAccess = true
			}
		}
	}
	return presence, nil
}

func (f *FakeStore) LockOrgAccess(_ context.Context, _ uuid.UUID, actorID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dir.lockedActors = append(f.dir.lockedActors, actorID)
	return nil
}

func (f *FakeStore) GroupMembers(_ context.Context, kind models.MemberKind, groupIDs []uuid.UUID) ([]models.GroupMember, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.GroupMember{}
	for _, gm := range f.dir.groupMembers[kind] {
		for _, id := range groupIDs {
			if gm.GroupID == id {
				out = append(out, gm)
				break
			}
		}
	}
	return out, nil
}

func (f *FakeStore) ActorDetails(_ context.Context, kind models.MemberKind, ids []uuid.UUID) (map[uuid.UUID]*models.MemberDetails, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[uuid.UUID]*models.MemberDetails{}
	for _, id := range ids {
		m := newMember(uuid.Nil, models.MemberRef{Kind: kind, ID: id}, "", time.Time{})
		if details := f.details(&m); details != nil {
			out[id] = details
		}
	}
	return out, nil
}

func (f *FakeStore) CreateMember(_ context.Context, in *store.NewMember) (*models.Member, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	if n := len(f.dir.members); n > 0 && !now.After(f.dir.members[n-1].member.CreatedAt) {
		now = f.dir.members[n-1].member.CreatedAt.Add(time.Microsecond)
	}
	m := newMember(in.SignerID, in.Member, string(in.Role), now)
	f.dir.members = append(f.dir.members, fakeMember{member: m, projectID: in.ProjectID})
	return &m, nil
}

func (f *FakeStore) UpdateMemberRole(_ context.Context, membershipID uuid.UUID, role models.Role) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.dir.members {
		if f.dir.members[i].member.MembershipID == membershipID {
			f.dir.members[i].member.Role = string(role)
			f.dir.members[i].member.CustomRoleID = nil
		}
	}
	return nil
}

func (f *FakeStore) DeleteMember(_ context.Context, membershipID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := f.dir.members[:0]
	for _, fm := range f.dir.members {
		if fm.member.MembershipID != membershipID {
			kept = append(kept, fm)
		}
	}
	f.dir.members = kept
	return nil
}

// Snapshot captures the signers, operations, memberships and directory rows and returns a function that puts
// them back, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := f.dir.clone()
	signers := maps.Clone(f.signers)
	operations := slices.Clone(f.operations)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.dir = saved
		f.signers = signers
		f.operations = operations
	}
}
