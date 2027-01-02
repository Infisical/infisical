package accesscontroltest

import (
	"bytes"
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeMemberships is an in-memory store.Memberships.
type FakeMemberships struct {
	mu          sync.Mutex
	memberships map[uuid.UUID]models.MembershipRecord
}

var _ store.Memberships = (*FakeMemberships)(nil)

func NewFakeMemberships() *FakeMemberships {
	return &FakeMemberships{memberships: map[uuid.UUID]models.MembershipRecord{}}
}

func (f *FakeMemberships) NewOrg() uuid.UUID                       { return uuid.New() }
func (f *FakeMemberships) NewProject(uuid.UUID) string             { return uuid.NewString() }
func (f *FakeMemberships) NewUser() uuid.UUID                      { return uuid.New() }
func (f *FakeMemberships) NewIdentity(uuid.UUID, string) uuid.UUID { return uuid.New() }
func (f *FakeMemberships) NewGroup(uuid.UUID) uuid.UUID            { return uuid.New() }

// Snapshot returns a function that puts the store back as it is now, for pgtx.NewInMemoryRunner.
func (f *FakeMemberships) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.MembershipRecord, len(f.memberships))
	for id, record := range f.memberships {
		saved[id] = record
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.memberships = saved
	}
}

// Count is the number of stored memberships, for tests asserting state is unchanged.
func (f *FakeMemberships) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.memberships)
}

// filter returns the matching memberships ordered by id the way Postgres orders uuids.
func (f *FakeMemberships) filter(keep func(models.MembershipRecord) bool) []*models.Membership {
	f.mu.Lock()
	defer f.mu.Unlock()
	var found []*models.Membership
	for _, record := range f.memberships {
		if keep(record) {
			found = append(found, models.RestoreMembership(record))
		}
	}
	sort.Slice(found, func(i, j int) bool {
		a, b := found[i].ID(), found[j].ID()
		return bytes.Compare(a[:], b[:]) < 0
	})
	return found
}

func (f *FakeMemberships) FindByActors(_ context.Context, scope models.Scope, actors []models.Actor, _ pgtx.ReadFrom) ([]*models.Membership, error) {
	return f.filter(func(record models.MembershipRecord) bool {
		return record.Scope.Equal(scope) && containsActor(actors, record.Actor)
	}), nil
}

func (f *FakeMemberships) FindDirectInProject(_ context.Context, orgID uuid.UUID, projectID string, actor models.Actor, _ pgtx.ReadFrom) ([]*models.Membership, error) {
	return f.filter(func(record models.MembershipRecord) bool {
		return record.Scope.OrgID == orgID && record.Scope.ProjectID == projectID && record.Actor == actor
	}), nil
}

func (f *FakeMemberships) FindByID(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*models.Membership, error) {
	found := f.filter(func(record models.MembershipRecord) bool { return record.ID == id })
	if len(found) == 0 {
		return nil, nil
	}
	return found[0], nil
}

func (f *FakeMemberships) FindByIDs(_ context.Context, scope models.Scope, ids []uuid.UUID, actorKind models.ActorKind, _ pgtx.ReadFrom) ([]*models.Membership, error) {
	return f.filter(func(record models.MembershipRecord) bool {
		return record.Scope.Equal(scope) && containsID(ids, record.ID) && (actorKind == "" || record.Actor.Kind == actorKind)
	}), nil
}

func (f *FakeMemberships) ListByScope(_ context.Context, scope models.Scope, actorKind models.ActorKind, _ pgtx.ReadFrom) ([]*models.Membership, error) {
	return f.filter(func(record models.MembershipRecord) bool {
		return record.Scope.Equal(scope) && (actorKind == "" || record.Actor.Kind == actorKind)
	}), nil
}

func (f *FakeMemberships) Insert(_ context.Context, membership *models.Membership) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	record := membership.Record()
	if _, exists := f.memberships[record.ID]; exists {
		return errutil.DatabaseErr("Insert membership").WithErrf("membership %s already exists", record.ID)
	}
	f.memberships[record.ID] = record
	return nil
}

func (f *FakeMemberships) Save(_ context.Context, membership *models.Membership) (*models.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	record := membership.Record()
	stored, exists := f.memberships[record.ID]
	if !exists {
		return nil, errutil.DatabaseErr("Save membership").WithErrf("membership %s no longer exists", record.ID)
	}
	stored.IsActive, stored.Status = record.IsActive, record.Status
	if membership.HasRoleChanges() {
		stored.Roles = record.Roles
	}
	f.memberships[record.ID] = stored
	return models.RestoreMembership(stored), nil
}

func (f *FakeMemberships) DeleteByIDs(_ context.Context, ids []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, id := range ids {
		delete(f.memberships, id)
	}
	return nil
}

func (f *FakeMemberships) LockByIDs(_ context.Context, ids []uuid.UUID) ([]uuid.UUID, error) {
	found := f.filter(func(record models.MembershipRecord) bool { return containsID(ids, record.ID) })
	locked := make([]uuid.UUID, len(found))
	for i, membership := range found {
		locked[i] = membership.ID()
	}
	return locked, nil
}

func (f *FakeMemberships) CountLiveRoleHolders(_ context.Context, count store.RoleHolderCount, now time.Time, _ pgtx.ReadFrom) (int, error) {
	holders := f.filter(func(record models.MembershipRecord) bool {
		if !record.IsActive || !record.Scope.Equal(count.Scope) || containsID(count.ExcludeMembershipIDs, record.ID) {
			return false
		}
		if count.OnlyMembershipIDs != nil && !containsID(count.OnlyMembershipIDs, record.ID) {
			return false
		}
		if count.Holders.UsersOnly && record.Actor.Kind != models.ActorUser {
			return false
		}
		for _, role := range record.Roles {
			if role.Role != count.Role {
				continue
			}
			unexpired := role.TemporaryAccessEndTime != nil && role.TemporaryAccessEndTime.After(now)
			if !role.IsTemporary || (count.Holders.CountsUnexpiredTemporary && unexpired) {
				return true
			}
		}
		return false
	})
	return len(holders), nil
}
