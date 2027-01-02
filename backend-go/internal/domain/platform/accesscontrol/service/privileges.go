package service

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// PrivilegeStore is the part of store.Privileges the service uses.
type PrivilegeStore interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Privilege, error)
	FindByNameInProject(ctx context.Context, projectID, name string) (*models.Privilege, error)
	FindForHolderByID(ctx context.Context, projectID string, holder models.Actor, id uuid.UUID, from pgtx.ReadFrom) (*models.Privilege, error)
	FindForHolderByName(ctx context.Context, projectID string, holder models.Actor, name string, includeFolderGrants bool) (*models.Privilege, error)
	ListForHolder(ctx context.Context, projectID string, holder models.Actor) ([]*models.Privilege, error)
	CountForHolder(ctx context.Context, projectID string, holder models.Actor, from pgtx.ReadFrom) (int, error)
	FindUserIDsWithActivePrivilege(ctx context.Context, projectID string, userIDs []uuid.UUID) (map[uuid.UUID]bool, error)
	ListForHolderWithApproval(ctx context.Context, projectID string, holder models.Actor) ([]store.PrivilegeWithApproval, error)
	IsLinkedToAccessApproval(ctx context.Context, id uuid.UUID) (bool, error)
	Insert(ctx context.Context, privilege *models.Privilege) (*models.Privilege, error)
	Save(ctx context.Context, privilege *models.Privilege) (*models.Privilege, error)
	DeleteByID(ctx context.Context, id uuid.UUID) (*models.Privilege, error)
}

// PrivilegeStores is what a privilege transaction works on.
type PrivilegeStores struct {
	Privileges PrivilegeStore
}

// DeletedGrantCloser closes the approval grants behind deleted privileges, in the transaction that
// deletes them. Approvals owns it.
type DeletedGrantCloser interface {
	CloseDeletedPrivilegeGrants(ctx context.Context, tx *pgtx.Tx, grantIDs []uuid.UUID) error
}

type PrivilegesDeps struct {
	Privileges PrivilegeStore
	Runner     pgtx.Runner[PrivilegeStores]
	// DeletedGrants may be nil until Approvals is wired; deleting a granted privilege is then refused,
	// since its grant would stay active with nothing behind it.
	DeletedGrants DeletedGrantCloser
}

// Privileges manages additional privileges. It makes no permission checks: the scope owner
// authorizes, then calls this.
type Privileges struct {
	deps PrivilegesDeps
}

func NewPrivileges(deps PrivilegesDeps) *Privileges { return &Privileges{deps: deps} }

// PrivilegeCountCap refuses when used privileges leave no room for another. Folder grants and expired
// privileges do not count.
type PrivilegeCountCap func(used int) error

func privilegeNotFound(id uuid.UUID) error {
	return errutil.NotFound("Additional privilege with id %s doesn't exist", id)
}

type CreatePrivilegeInput struct {
	ProjectID string
	Holder    models.Actor
	Name      string
	Rules     []casl.Rule
	Temporary models.TemporaryInput
	CountCap  PrivilegeCountCap
}

func (s *Privileges) Create(ctx context.Context, in CreatePrivilegeInput) (*models.Privilege, error) {
	if in.CountCap != nil {
		used, err := s.deps.Privileges.CountForHolder(ctx, in.ProjectID, in.Holder, pgtx.Primary)
		if err != nil {
			return nil, err
		}
		if err := in.CountCap(used); err != nil {
			return nil, err
		}
	}
	taken, err := s.deps.Privileges.FindForHolderByName(ctx, in.ProjectID, in.Holder, in.Name, true)
	if err != nil {
		return nil, err
	}
	if taken != nil {
		return nil, errutil.BadRequest("Additional privilege with name %s exists", in.Name)
	}
	privilege, err := models.NewPrivilege(models.NewPrivilegeInput{
		ProjectID: in.ProjectID, Holder: in.Holder, Name: in.Name, Rules: in.Rules, Temporary: in.Temporary,
	}, time.Now())
	if err != nil {
		return nil, err
	}
	return s.deps.Privileges.Insert(ctx, privilege)
}

// Change applies the changes to the holder's privilege. countCap, when given, is checked only when the
// change brings an expired privilege back, since only then does it take a slot.
func (s *Privileges) Change(ctx context.Context, projectID string, holder models.Actor, id uuid.UUID, changes models.PrivilegeChanges, countCap PrivilegeCountCap) (*models.Privilege, error) {
	// From the primary: Save writes back every field, so a lagging replica's copy would undo a change just made.
	privilege, err := s.deps.Privileges.FindForHolderByID(ctx, projectID, holder, id, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if privilege == nil {
		return nil, privilegeNotFound(id)
	}
	now := time.Now()
	wasExpired := privilege.HasExpired(now)
	if err := privilege.Change(changes); err != nil {
		return nil, err
	}
	if countCap != nil && wasExpired && !privilege.HasExpired(now) {
		used, err := s.deps.Privileges.CountForHolder(ctx, projectID, holder, pgtx.Primary)
		if err != nil {
			return nil, err
		}
		if err := countCap(used); err != nil {
			return nil, err
		}
	}
	return s.deps.Privileges.Save(ctx, privilege)
}

func (s *Privileges) closeDeletedGrants(ctx context.Context, tx *pgtx.Tx, grantIDs ...*uuid.UUID) error {
	var ids []uuid.UUID
	for _, id := range grantIDs {
		if id != nil && !slices.Contains(ids, *id) {
			ids = append(ids, *id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	if s.deps.DeletedGrants == nil {
		return errors.New("accesscontrol: no handler for deleted privilege grants is registered")
	}
	return s.deps.DeletedGrants.CloseDeletedPrivilegeGrants(ctx, tx, ids)
}

// Delete removes the holder's privilege and closes the approval grant behind it in the same transaction.
func (s *Privileges) Delete(ctx context.Context, projectID string, holder models.Actor, id uuid.UUID) (*models.Privilege, error) {
	privilege, err := s.Get(ctx, projectID, holder, id)
	if err != nil {
		return nil, err
	}
	var deleted *models.Privilege
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, stores PrivilegeStores, tx *pgtx.Tx) error {
		var err error
		if deleted, err = stores.Privileges.DeleteByID(ctx, privilege.ID()); err != nil || deleted == nil {
			return err
		}
		return s.closeDeletedGrants(ctx, tx, deleted.GrantID())
	})
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, privilegeNotFound(id)
	}
	return deleted, nil
}

func (s *Privileges) Get(ctx context.Context, projectID string, holder models.Actor, id uuid.UUID) (*models.Privilege, error) {
	privilege, err := s.deps.Privileges.FindForHolderByID(ctx, projectID, holder, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if privilege == nil {
		return nil, privilegeNotFound(id)
	}
	return privilege, nil
}

func (s *Privileges) GetByName(ctx context.Context, projectID string, holder models.Actor, name string) (*models.Privilege, error) {
	privilege, err := s.deps.Privileges.FindForHolderByName(ctx, projectID, holder, name, false)
	if err != nil {
		return nil, err
	}
	if privilege == nil {
		return nil, errutil.NotFound("Additional privilege with name %s doesn't exist", name)
	}
	return privilege, nil
}

func (s *Privileges) List(ctx context.Context, projectID string, holder models.Actor) ([]*models.Privilege, error) {
	return s.deps.Privileges.ListForHolder(ctx, projectID, holder)
}

func (s *Privileges) ListWithApproval(ctx context.Context, projectID string, holder models.Actor) ([]store.PrivilegeWithApproval, error) {
	return s.deps.Privileges.ListForHolderWithApproval(ctx, projectID, holder)
}

// FindByID returns any holder's privilege, or nil when there is none.
func (s *Privileges) FindByID(ctx context.Context, id uuid.UUID) (*models.Privilege, error) {
	return s.deps.Privileges.FindByID(ctx, id)
}

func (s *Privileges) FindByNameInProject(ctx context.Context, projectID, name string) (*models.Privilege, error) {
	return s.deps.Privileges.FindByNameInProject(ctx, projectID, name)
}

func (s *Privileges) IsLinkedToAccessApproval(ctx context.Context, id uuid.UUID) (bool, error) {
	return s.deps.Privileges.IsLinkedToAccessApproval(ctx, id)
}

func (s *Privileges) FindUserIDsWithActivePrivilege(ctx context.Context, projectID string, userIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	return s.deps.Privileges.FindUserIDsWithActivePrivilege(ctx, projectID, userIDs)
}

// CreateForGrant issues the privilege an approval grant gives, inside the caller's transaction so it
// rolls back with the grant. The caller locks the user's project memberships first, so a concurrent
// removal cannot miss the new row.
func (s *Privileges) CreateForGrant(ctx context.Context, tx *pgtx.Tx, in models.GrantPrivilegeInput) (*models.Privilege, error) {
	var created *models.Privilege
	err := s.deps.Runner.Within(tx).Run(ctx, func(ctx context.Context, stores PrivilegeStores, _ *pgtx.Tx) error {
		var err error
		created, err = stores.Privileges.Insert(ctx, models.IssuePrivilegeForGrant(in, time.Now()))
		return err
	})
	return created, err
}
