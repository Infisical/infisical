package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// PrivilegeApproval is the access approval request behind a privilege, if one created it.
type PrivilegeApproval struct {
	IsLinked              bool
	RequestID             *uuid.UUID
	PolicyApproverUserIDs []uuid.UUID
}

type PrivilegeWithApproval struct {
	Privilege *models.Privilege
	Approval  PrivilegeApproval
}

// DeletedPrivileges reports a bulk delete. GrantIDs are the approval grants behind the deleted
// privileges; the caller closes them in the same transaction.
type DeletedPrivileges struct {
	Count    int
	GrantIDs []uuid.UUID
}

// Privileges stores additional privileges. Lookups return (nil, nil) when absent. Reads scoped to a
// holder skip folder grants, which are not managed as privileges.
type Privileges interface {
	// FindByID includes folder grants, so a caller with only the id can tell whose it is.
	FindByID(ctx context.Context, id uuid.UUID) (*models.Privilege, error)
	FindByNameInProject(ctx context.Context, projectID, name string) (*models.Privilege, error)
	FindForHolderByID(ctx context.Context, projectID string, holder models.Actor, id uuid.UUID, from pgtx.ReadFrom) (*models.Privilege, error)
	// FindForHolderByName looks among folder grants too when includeFolderGrants is set.
	FindForHolderByName(ctx context.Context, projectID string, holder models.Actor, name string, includeFolderGrants bool) (*models.Privilege, error)
	ListForHolder(ctx context.Context, projectID string, holder models.Actor) ([]*models.Privilege, error)
	// CountForHolder leaves out expired privileges: nothing reaps them.
	CountForHolder(ctx context.Context, projectID string, holder models.Actor, from pgtx.ReadFrom) (int, error)
	// FindUserIDsWithActivePrivilege returns which of userIDs hold an unexpired privilege in the project.
	FindUserIDsWithActivePrivilege(ctx context.Context, projectID string, userIDs []uuid.UUID) (map[uuid.UUID]bool, error)
	ListForHolderWithApproval(ctx context.Context, projectID string, holder models.Actor) ([]PrivilegeWithApproval, error)
	IsLinkedToAccessApproval(ctx context.Context, id uuid.UUID) (bool, error)

	Insert(ctx context.Context, privilege *models.Privilege) (*models.Privilege, error)
	Save(ctx context.Context, privilege *models.Privilege) (*models.Privilege, error)
	// DeleteByID returns the deleted privilege, or nil when it was already gone.
	DeleteByID(ctx context.Context, id uuid.UUID) (*models.Privilege, error)
	// DeleteForHolderInScope deletes what the holder has at an org or project scope, folder grants
	// included. Resource scopes and groups hold none.
	DeleteForHolderInScope(ctx context.Context, scope models.Scope, holder models.Actor) (DeletedPrivileges, error)
}
