package accesscontroltest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakePrivileges is an in-memory store.Privileges. It knows no approval requests, so every privilege
// reads as unlinked.
type FakePrivileges struct {
	mu         sync.Mutex
	privileges map[uuid.UUID]models.PrivilegeRecord
}

var _ store.Privileges = (*FakePrivileges)(nil)

func NewFakePrivileges() *FakePrivileges {
	return &FakePrivileges{privileges: map[uuid.UUID]models.PrivilegeRecord{}}
}

// Snapshot returns a function that puts the store back as it is now, for pgtx.NewInMemoryRunner.
func (f *FakePrivileges) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.PrivilegeRecord, len(f.privileges))
	for id, record := range f.privileges {
		saved[id] = record
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.privileges = saved
	}
}

func (f *FakePrivileges) filter(keep func(models.PrivilegeRecord) bool) []*models.Privilege {
	var found []*models.Privilege
	for _, record := range f.privileges {
		if keep(record) {
			found = append(found, models.RestorePrivilege(record))
		}
	}
	sort.Slice(found, func(i, j int) bool { return found[i].Name() < found[j].Name() })
	return found
}

func firstPrivilege(privileges []*models.Privilege) *models.Privilege {
	if len(privileges) == 0 {
		return nil
	}
	return privileges[0]
}

func heldBy(projectID string, holder models.Actor, includeFolderGrants bool) func(models.PrivilegeRecord) bool {
	return func(r models.PrivilegeRecord) bool {
		return r.ProjectID == projectID && r.Holder == holder && (includeFolderGrants || r.FolderID == nil)
	}
}

func expired(r models.PrivilegeRecord) bool {
	return r.IsTemporary && r.EndsAt != nil && !r.EndsAt.After(time.Now())
}

func (f *FakePrivileges) FindByID(_ context.Context, id uuid.UUID) (*models.Privilege, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return firstPrivilege(f.filter(func(r models.PrivilegeRecord) bool { return r.ID == id })), nil
}

func (f *FakePrivileges) FindByNameInProject(_ context.Context, projectID, name string) (*models.Privilege, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return firstPrivilege(f.filter(func(r models.PrivilegeRecord) bool { return r.ProjectID == projectID && r.Name == name })), nil
}

func (f *FakePrivileges) FindForHolderByID(_ context.Context, projectID string, holder models.Actor, id uuid.UUID, _ pgtx.ReadFrom) (*models.Privilege, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	held := heldBy(projectID, holder, false)
	return firstPrivilege(f.filter(func(r models.PrivilegeRecord) bool { return held(r) && r.ID == id })), nil
}

func (f *FakePrivileges) FindForHolderByName(_ context.Context, projectID string, holder models.Actor, name string, includeFolderGrants bool) (*models.Privilege, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	held := heldBy(projectID, holder, includeFolderGrants)
	return firstPrivilege(f.filter(func(r models.PrivilegeRecord) bool { return held(r) && r.Name == name })), nil
}

func (f *FakePrivileges) ListForHolder(_ context.Context, projectID string, holder models.Actor) ([]*models.Privilege, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.filter(heldBy(projectID, holder, false)), nil
}

func (f *FakePrivileges) CountForHolder(_ context.Context, projectID string, holder models.Actor, _ pgtx.ReadFrom) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	held := heldBy(projectID, holder, false)
	return len(f.filter(func(r models.PrivilegeRecord) bool { return held(r) && !expired(r) })), nil
}

func (f *FakePrivileges) FindUserIDsWithActivePrivilege(_ context.Context, projectID string, userIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	holders := map[uuid.UUID]bool{}
	for _, userID := range userIDs {
		held := heldBy(projectID, models.Actor{Kind: models.ActorUser, ID: userID}, false)
		if len(f.filter(func(r models.PrivilegeRecord) bool { return held(r) && !expired(r) })) > 0 {
			holders[userID] = true
		}
	}
	return holders, nil
}

func (f *FakePrivileges) ListForHolderWithApproval(ctx context.Context, projectID string, holder models.Actor) ([]store.PrivilegeWithApproval, error) {
	privileges, _ := f.ListForHolder(ctx, projectID, holder)
	listed := make([]store.PrivilegeWithApproval, 0, len(privileges))
	for _, privilege := range privileges {
		listed = append(listed, store.PrivilegeWithApproval{
			Privilege: privilege, Approval: store.PrivilegeApproval{PolicyApproverUserIDs: []uuid.UUID{}},
		})
	}
	return listed, nil
}

func (f *FakePrivileges) IsLinkedToAccessApproval(context.Context, uuid.UUID) (bool, error) {
	return false, nil
}

func (f *FakePrivileges) Insert(_ context.Context, privilege *models.Privilege) (*models.Privilege, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	record := privilege.Record()
	f.privileges[record.ID] = record
	return models.RestorePrivilege(record), nil
}

func (f *FakePrivileges) Save(ctx context.Context, privilege *models.Privilege) (*models.Privilege, error) {
	return f.Insert(ctx, privilege)
}

func (f *FakePrivileges) DeleteByID(_ context.Context, id uuid.UUID) (*models.Privilege, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	record, ok := f.privileges[id]
	if !ok {
		return nil, nil
	}
	delete(f.privileges, id)
	return models.RestorePrivilege(record), nil
}

func (f *FakePrivileges) DeleteForHolderInScope(_ context.Context, scope models.Scope, holder models.Actor) (store.DeletedPrivileges, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var deleted store.DeletedPrivileges
	if holder.Kind == models.ActorGroup || scope.Kind == models.ScopeResource {
		return deleted, nil
	}
	for id, record := range f.privileges {
		inScope := record.ProjectID == scope.ProjectID
		if scope.Kind == models.ScopeOrganization {
			inScope = record.ProjectID == "" && record.OrgID != nil && *record.OrgID == scope.OrgID
		}
		if record.Holder != holder || !inScope {
			continue
		}
		delete(f.privileges, id)
		deleted.Count++
		if record.GrantID != nil {
			deleted.GrantIDs = append(deleted.GrantIDs, *record.GrantID)
		}
	}
	return deleted, nil
}
