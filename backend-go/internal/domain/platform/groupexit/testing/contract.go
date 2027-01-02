package groupexittest

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/groupexit/store"
)

// Fixtures seeds the rows the contract needs in the store under test.
type Fixtures interface {
	NewOrg() uuid.UUID
	NewProject(orgID uuid.UUID) string
	NewUser() uuid.UUID
	AddProjectMember(projectID string, userID uuid.UUID)
	AddPrivilege(projectID string, userID uuid.UUID, grantID *uuid.UUID)
	AddProjectKey(projectID string, receiverID uuid.UUID)
	CountPrivileges(userID uuid.UUID) int
	CountProjectKeys(userID uuid.UUID) int
}

func RunStoreContract(t *testing.T, s store.Store, f Fixtures) {
	ctx := context.Background()

	t.Run("FindRootOrgID returns the org itself for a root org and nil for a missing one", func(t *testing.T) {
		org := f.NewOrg()
		root, err := s.FindRootOrgID(ctx, org)
		require.NoError(t, err)
		require.Equal(t, org, *root)
		missing, err := s.FindRootOrgID(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, missing)
	})

	t.Run("DeleteUnreachablePrivileges keeps privileges in projects the actor still reaches and in other orgs", func(t *testing.T) {
		org, otherOrg := f.NewOrg(), f.NewOrg()
		left, kept, elsewhere := f.NewProject(org), f.NewProject(org), f.NewProject(otherOrg)
		user := f.NewUser()
		f.AddProjectMember(kept, user)
		f.AddPrivilege(left, user, nil)
		f.AddPrivilege(kept, user, nil)
		f.AddPrivilege(elsewhere, user, nil)

		grants, err := s.DeleteUnreachablePrivileges(ctx, org, []uuid.UUID{user}, nil)
		require.NoError(t, err)
		require.Empty(t, grants)
		require.Equal(t, 2, f.CountPrivileges(user))

		grants, err = s.DeleteUnreachablePrivileges(ctx, org, []uuid.UUID{user}, nil)
		require.NoError(t, err)
		require.Empty(t, grants)
		require.Equal(t, 2, f.CountPrivileges(user))
	})

	t.Run("DeleteUnreachableProjectKeys keeps the keys of projects the user still reaches", func(t *testing.T) {
		org := f.NewOrg()
		left, kept := f.NewProject(org), f.NewProject(org)
		user, bystander := f.NewUser(), f.NewUser()
		f.AddProjectMember(kept, user)
		f.AddProjectKey(left, user)
		f.AddProjectKey(kept, user)
		f.AddProjectKey(left, bystander)

		require.NoError(t, s.DeleteUnreachableProjectKeys(ctx, org, []uuid.UUID{user}))
		require.Equal(t, 1, f.CountProjectKeys(user))
		require.Equal(t, 1, f.CountProjectKeys(bystander))
	})

	t.Run("ClearAgentVaultPersonalValues with no actors does nothing", func(t *testing.T) {
		require.NoError(t, s.ClearAgentVaultPersonalValues(ctx, f.NewOrg(), nil, nil))
	})
}
