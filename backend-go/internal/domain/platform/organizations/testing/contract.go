package organizationstest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/organizations/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract is what every organization store must do, in memory or on Postgres. newOrg
// creates the organization a case starts from.
func RunStoreContract(t *testing.T, s store.Store, newOrg func(t *testing.T, seed Seed) uuid.UUID) {
	ctx := context.Background()

	t.Run("reads a root organization as its own root", func(t *testing.T) {
		orgID := newOrg(t, Seed{Name: "root-" + uuid.NewString()})

		org, err := s.Find(ctx, orgID, pgtx.Primary)
		require.NoError(t, err)
		rootOrgID, err := s.FindRootOrgID(ctx, orgID)
		require.NoError(t, err)

		require.False(t, org.IsSubOrg())
		require.Equal(t, orgID, org.RootID())
		require.Equal(t, orgID, *rootOrgID)
		require.True(t, org.UsesNewPrivilegeSystem())
	})

	t.Run("reads a sub-organization under its root", func(t *testing.T) {
		rootID := newOrg(t, Seed{Name: "root-" + uuid.NewString()})
		subID := newOrg(t, Seed{Name: "sub-" + uuid.NewString(), RootOrgID: rootID})

		org, err := s.Find(ctx, subID, pgtx.Primary)
		require.NoError(t, err)
		rootOrgID, err := s.FindRootOrgID(ctx, subID)
		require.NoError(t, err)
		view, err := s.FindView(ctx, subID, pgtx.Primary)
		require.NoError(t, err)

		require.True(t, org.IsSubOrg())
		require.Equal(t, rootID, *rootOrgID)
		require.Equal(t, rootID, *view.RootOrgID)
		require.Equal(t, rootID, *view.ParentOrgID)
	})

	t.Run("returns nothing for an organization that does not exist", func(t *testing.T) {
		missing := uuid.New()

		org, err := s.Find(ctx, missing, pgtx.Primary)
		require.NoError(t, err)
		require.Nil(t, org)
		view, err := s.FindView(ctx, missing, pgtx.Primary)
		require.NoError(t, err)
		require.Nil(t, view)
		rootOrgID, err := s.FindRootOrgID(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, rootOrgID)
	})

	t.Run("reads the row the API returns with its defaults", func(t *testing.T) {
		name := "view-" + uuid.NewString()
		orgID := newOrg(t, Seed{Name: name, UserTokenExpiration: "30d"})

		view, err := s.FindView(ctx, orgID, pgtx.Primary)

		require.NoError(t, err)
		require.Equal(t, name, view.Name)
		require.Equal(t, "member", view.DefaultMembershipRole)
		require.Equal(t, "none", view.SsoMfaTrust)
		require.Equal(t, "30d", *view.UserTokenExpiration)
		require.Nil(t, view.RootOrgID)
	})

	t.Run("lists the organizations among the ids that exist", func(t *testing.T) {
		first := newOrg(t, Seed{Name: "a-" + uuid.NewString()})
		second := newOrg(t, Seed{Name: "b-" + uuid.NewString()})

		views, err := s.ListViewsByIDs(ctx, []uuid.UUID{first, uuid.New(), second})
		require.NoError(t, err)
		none, err := s.ListViewsByIDs(ctx, nil)
		require.NoError(t, err)

		ids := []uuid.UUID{}
		for _, view := range views {
			ids = append(ids, view.ID)
		}
		require.ElementsMatch(t, []uuid.UUID{first, second}, ids)
		require.Empty(t, none)
	})

	t.Run("saves a privilege system upgrade once", func(t *testing.T) {
		orgID := newOrg(t, Seed{Name: "old-" + uuid.NewString(), OnOldPrivilegeSystem: true})
		at := time.Now().UTC().Truncate(time.Millisecond)
		org, err := s.Find(ctx, orgID, pgtx.Primary)
		require.NoError(t, err)
		stale, err := s.Find(ctx, orgID, pgtx.Primary)
		require.NoError(t, err)
		require.NoError(t, org.UpgradePrivilegeSystem("ada@example.com", at))
		require.NoError(t, stale.UpgradePrivilegeSystem("grace@example.com", at))

		saved, err := s.SavePrivilegeSystemUpgrade(ctx, org)
		require.NoError(t, err)
		savedAgain, err := s.SavePrivilegeSystemUpgrade(ctx, stale)
		require.NoError(t, err)

		view, err := s.FindView(ctx, orgID, pgtx.Primary)
		require.NoError(t, err)
		require.True(t, saved)
		require.False(t, savedAgain)
		require.True(t, view.ShouldUseNewPrivilegeSystem)
		require.Equal(t, "ada@example.com", *view.PrivilegeUpgradeInitiatedByUsername)
		require.WithinDuration(t, at, *view.PrivilegeUpgradeInitiatedAt, time.Millisecond)
	})
}
