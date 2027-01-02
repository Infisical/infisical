package organizationstest

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract is what every organization store must do, in memory or on Postgres. newOrg
// creates the organization a case starts from.
func RunStoreContract(t *testing.T, s store.Store, newOrg func(t *testing.T, seed Seed) uuid.UUID) {
	ctx := context.Background()

	t.Run("creates, patches and deletes an organization", func(t *testing.T) {
		id := uuid.New()
		org := models.Restore(models.Record{ID: id, Name: "Lifecycle", Slug: "lifecycle-" + id.String(),
			CreatedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC(), ShouldUseNewPrivilegeSystem: true})
		created, err := s.Create(ctx, org)
		require.NoError(t, err)
		require.Equal(t, id, created.ID)
		require.True(t, created.ShouldUseNewPrivilegeSystem)
		before, err := s.FindView(ctx, id, pgtx.Primary)
		require.NoError(t, err)
		_, err = s.UpdateSettings(ctx, id, &models.SettingsPatch{})
		require.Error(t, err)
		unchanged, err := s.FindView(ctx, id, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, before, unchanged)
		name := "Renamed"
		limit := 100
		setLimit := &limit
		updated, err := s.UpdateSettings(ctx, id, &models.SettingsPatch{Name: &name, MaxSharedSecretViewLimit: &setLimit})
		require.NoError(t, err)
		require.Equal(t, name, updated.Name)
		require.Equal(t, &limit, updated.MaxSharedSecretViewLimit)
		require.Equal(t, created.Slug, updated.Slug)
		setLimit = nil
		updated, err = s.UpdateSettings(ctx, id, &models.SettingsPatch{MaxSharedSecretViewLimit: &setLimit})
		require.NoError(t, err)
		require.Nil(t, updated.MaxSharedSecretViewLimit)
		updated, err = s.UpdateSettings(ctx, id, &models.SettingsPatch{SecretShareBrandConfig: json.RawMessage(`{"primaryColor":"#FF5733"}`)})
		require.NoError(t, err)
		require.JSONEq(t, `{"primaryColor":"#FF5733"}`, string(updated.SecretShareBrandConfig))
		updated, err = s.UpdateSettings(ctx, id, &models.SettingsPatch{SecretShareBrandConfig: json.RawMessage("null")})
		require.NoError(t, err)
		require.Nil(t, updated.SecretShareBrandConfig)
		deleted, err := s.Delete(ctx, id)
		require.NoError(t, err)
		require.Equal(t, name, deleted.Name)
		missing, err := s.Delete(ctx, id)
		require.NoError(t, err)
		require.Nil(t, missing)
	})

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

	t.Run("finds and pages directory entries using a literal search", func(t *testing.T) {
		prefix := "directory-" + uuid.NewString()
		a := newOrg(t, Seed{Name: prefix + " A_%\\"})
		b := newOrg(t, Seed{Name: prefix + " B_%"})
		sub := newOrg(t, Seed{Name: prefix + " C_%", RootOrgID: a})
		newOrg(t, Seed{Name: prefix + " unrelated"})

		found, err := s.FindOrganizationBySlug(ctx, prefix+" C_%")
		require.NoError(t, err)
		require.Equal(t, sub, found.ID)
		found, err = s.FindOrganizationBySlug(ctx, prefix+" unknown")
		require.NoError(t, err)
		require.Nil(t, found)
		entries, err := s.ListOrganizations(ctx, []uuid.UUID{a, a, uuid.New(), sub}, pgtx.Primary)
		require.NoError(t, err)
		require.Len(t, entries, 2)
		entries, err = s.ListOrganizations(ctx, nil, pgtx.Primary)
		require.NoError(t, err)
		require.NotNil(t, entries)
		require.Empty(t, entries)

		page, err := s.ListRootOrganizations(ctx, models.RootOrganizationsQuery{Search: "_%", Limit: 1, Offset: 1})
		require.NoError(t, err)
		require.Equal(t, 2, page.TotalCount)
		require.Equal(t, b, page.Organizations[0].ID)
		page, err = s.ListRootOrganizations(ctx, models.RootOrganizationsQuery{Search: "\\", Limit: 10})
		require.NoError(t, err)
		require.Equal(t, 1, page.TotalCount)
		require.Equal(t, a, page.Organizations[0].ID)
		page, err = s.ListRootOrganizations(ctx, models.RootOrganizationsQuery{Search: prefix, Limit: 1, Offset: 10})
		require.NoError(t, err)
		require.Equal(t, 3, page.TotalCount)
		require.Empty(t, page.Organizations)
	})

	t.Run("separates root, own, and sub-organization settings", func(t *testing.T) {
		rootName := "root-" + uuid.NewString()
		root := newOrg(t, Seed{Name: rootName, EnforceMfa: true, UserTokenExpiration: "30d"})
		sub := newOrg(t, Seed{Name: "sub-" + uuid.NewString(), RootOrgID: root})

		asRoot, err := s.FindRootOrganization(ctx, sub)
		require.NoError(t, err)
		require.Nil(t, asRoot)
		asRoot, err = s.FindRootOrganizationBySlug(ctx, rootName)
		require.NoError(t, err)
		require.Equal(t, root, asRoot.ID())
		createdAt, err := s.FindCreatedAt(ctx, root)
		require.NoError(t, err)
		require.Equal(t, asRoot.Record().CreatedAt, *createdAt)
		settings, err := s.FindOrganizationSettings(ctx, sub)
		require.NoError(t, err)
		require.Equal(t, root, *settings.RootOrgID)
		require.Nil(t, settings.UserTokenExpiration)
		require.False(t, settings.EnforceMfa)
		mfa, err := s.FindRootMfaSettings(ctx, sub)
		require.NoError(t, err)
		require.Equal(t, root, mfa.ID)
		require.True(t, mfa.EnforceMfa)
		require.Nil(t, mfa.AllowedMfaMethods)
		roots, err := s.ListMfaEnforcingRoots(ctx, []uuid.UUID{root, sub, uuid.New()})
		require.NoError(t, err)
		require.Equal(t, []models.MfaSettings{*mfa}, roots)
		expiration, err := s.FindUserTokenExpiration(ctx, root)
		require.NoError(t, err)
		require.Equal(t, "30d", *expiration)
		expiration, err = s.FindUserTokenExpiration(ctx, sub)
		require.NoError(t, err)
		require.Nil(t, expiration)
	})

	t.Run("reads AI settings for an existing row and never creates a missing org", func(t *testing.T) {
		id := newOrg(t, Seed{Name: "ai-" + uuid.NewString()})
		model := "example-model"
		missing := uuid.New()
		empty, err := s.FindAiSettings(ctx, id)
		require.NoError(t, err)
		require.Equal(t, &models.AiSettings{}, empty)
		saved, err := s.UpdateAiSettings(ctx, id, models.AiSettings{Model: &model})
		require.NoError(t, err)
		require.True(t, saved)
		saved, err = s.UpdateAiSettings(ctx, missing, models.AiSettings{})
		require.NoError(t, err)
		require.False(t, saved)
		absent, err := s.FindAiSettings(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, absent)
		unchanged, err := s.FindAiSettings(ctx, id)
		require.NoError(t, err)
		require.Equal(t, &models.AiSettings{Model: &model}, unchanged)
		saved, err = s.UpdateAiSettings(ctx, id, models.AiSettings{})
		require.NoError(t, err)
		require.True(t, saved)
		cleared, err := s.FindAiSettings(ctx, id)
		require.NoError(t, err)
		require.Equal(t, empty, cleared)
	})

	t.Run("keeps sub-org queries scoped to the requested root or parent", func(t *testing.T) {
		rootName := "tree-" + uuid.NewString()
		root := newOrg(t, Seed{Name: rootName})
		unrelated := newOrg(t, Seed{Name: "other-" + uuid.NewString()})
		first := newOrg(t, Seed{Name: "Alpha", RootOrgID: root})
		child := newOrg(t, Seed{Name: "Beta", RootOrgID: root, ParentOrgID: first})
		newOrg(t, Seed{Name: "Beta", RootOrgID: unrelated})

		count, err := s.CountSubOrganizations(ctx, root)
		require.NoError(t, err)
		require.Equal(t, 2, count)
		org, err := s.FindSubOrganization(ctx, unrelated, child)
		require.NoError(t, err)
		require.Nil(t, org)
		org, err = s.FindSubOrganization(ctx, root, child)
		require.NoError(t, err)
		require.Equal(t, child, org.ID())
		org, err = s.FindSubOrganizationBySlug(ctx, root, "Beta")
		require.NoError(t, err)
		require.Nil(t, org)
		org, err = s.FindSubOrganizationBySlug(ctx, first, "Beta")
		require.NoError(t, err)
		require.Equal(t, child, org.ID())
		org, err = s.FindSubOrganizationInRootBySlug(ctx, root, "Beta")
		require.NoError(t, err)
		require.Equal(t, child, org.ID())

		trees, err := s.ListRootOrgTrees(ctx, []uuid.UUID{first, child, root, root}, pgtx.Primary)
		require.NoError(t, err)
		require.Len(t, trees, 1)
		require.Equal(t, root, trees[0].OrgIDs[0])
		require.ElementsMatch(t, []uuid.UUID{root, first, child}, trees[0].OrgIDs)
		names, err := s.ListOrgTreeNames(ctx, child)
		require.NoError(t, err)
		require.ElementsMatch(t, []models.OrganizationName{
			{ID: root, Name: rootName}, {ID: first, Name: "Alpha", RootOrgID: &root}, {ID: child, Name: "Beta", RootOrgID: &root},
		}, names)
		allNames, err := s.ListAllOrgNames(ctx)
		require.NoError(t, err)
		require.Subset(t, allNames, names)
		selected, err := s.ListOrgNames(ctx, []uuid.UUID{child, uuid.New()}, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, []models.OrganizationName{{ID: child, Name: "Beta", RootOrgID: &root}}, selected)

		limit := 1
		page, err := s.ListSubOrganizations(ctx, models.SubOrgQuery{RootOrgID: root, Search: "a", Limit: &limit, Order: models.SubOrgDescending}, nil)
		require.NoError(t, err)
		require.Equal(t, 2, page.TotalCount)
		require.Equal(t, child, page.SubOrgs[0].ID())
		page, err = s.ListSubOrganizations(ctx, models.SubOrgQuery{RootOrgID: root}, []uuid.UUID{})
		require.NoError(t, err)
		require.Empty(t, page.SubOrgs)
		require.Zero(t, page.TotalCount)
		page, err = s.ListSubOrganizations(ctx, models.SubOrgQuery{RootOrgID: root}, []uuid.UUID{child, unrelated})
		require.NoError(t, err)
		require.Equal(t, 1, page.TotalCount)
		require.Equal(t, child, page.SubOrgs[0].ID())

		renamed := "Renamed"
		org, err = s.RenameSubOrganization(ctx, root, models.SubOrgRename{Name: &renamed})
		require.NoError(t, err)
		require.Nil(t, org)
		unchanged, err := s.FindRootOrganization(ctx, root)
		require.NoError(t, err)
		require.Equal(t, rootName, unchanged.Name())
		org, err = s.RenameSubOrganization(ctx, child, models.SubOrgRename{Name: &renamed})
		require.NoError(t, err)
		require.Equal(t, renamed, org.Name())
		require.Equal(t, "Beta", org.Slug())
		rejected, err := s.RenameSubOrganization(ctx, child, models.SubOrgRename{})
		require.Error(t, err)
		require.Nil(t, rejected)
		saved, err := s.FindSubOrganization(ctx, root, child)
		require.NoError(t, err)
		require.Equal(t, org.Record(), saved.Record())
	})

	t.Run("counts no billable actors in a missing org", func(t *testing.T) {
		missing := uuid.New()
		counts, err := s.CountBillableOrgActors(ctx, &missing)
		require.NoError(t, err)
		require.Equal(t, models.BillableActors{}, counts)
		breakdown, err := s.GetBillableIdentityOwnershipBreakdown(ctx, &missing)
		require.NoError(t, err)
		require.NotNil(t, breakdown)
		require.Empty(t, breakdown)
	})
}
