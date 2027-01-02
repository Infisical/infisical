package pammembershiptest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/domain/pam/membership/store"
)

// Fixtures seeds what the membership store reads but does not own. FakeStore implements it.
type Fixtures interface {
	NewOrg(t *testing.T) uuid.UUID
	NewPamProject(t *testing.T, orgID uuid.UUID) string
	NewUser(t *testing.T, orgID uuid.UUID, active bool) uuid.UUID
	NewIdentity(t *testing.T, orgID uuid.UUID, active bool) uuid.UUID
	NewGroup(t *testing.T, orgID uuid.UUID, active bool, userIDs, identityIDs []uuid.UUID) uuid.UUID
	AddAccessRequest(t *testing.T, projectID string, userID uuid.UUID)
	AccessRequests(t *testing.T, projectID string) int
}

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	now := time.Now()

	t.Run("project memberships: create, find, set role, admins and delete", func(t *testing.T) {
		ctx := t.Context()
		orgID := fx.NewOrg(t)
		projectID := fx.NewPamProject(t, orgID)
		alice, bob := fx.NewUser(t, orgID, true), fx.NewUser(t, orgID, true)

		missing, err := s.FindProjectMembership(ctx, projectID, models.User(alice))
		require.NoError(t, err)
		require.Nil(t, missing)

		a, err := s.Create(ctx, store.NewMembership{OrgID: orgID, ProjectID: projectID, Subject: models.User(alice)})
		require.NoError(t, err)
		g, err := s.AddRole(ctx, a.ID, "admin", nil)
		require.NoError(t, err)
		require.Equal(t, models.Grant{Role: "admin"}, g)
		b, err := s.Create(ctx, store.NewMembership{OrgID: orgID, ProjectID: projectID, Subject: models.User(bob)})
		require.NoError(t, err)
		require.NoError(t, s.SetRole(ctx, b.ID, "member"))

		found, err := s.FindProjectMembership(ctx, projectID, models.User(alice))
		require.NoError(t, err)
		require.Equal(t, a.ID, found.ID)
		require.Equal(t, []models.Grant{{Role: "admin"}}, found.Grants)

		others, among, err := s.LiveProjectAdmins(ctx, projectID, a.ID, now)
		require.NoError(t, err)
		require.Equal(t, []int{0, 1}, []int{others, among})
		require.NoError(t, s.SetRole(ctx, b.ID, "admin"))
		others, among, err = s.LiveProjectAdmins(ctx, projectID, a.ID, now)
		require.NoError(t, err)
		require.Equal(t, []int{1, 1}, []int{others, among})

		members, err := s.ListProjectMembers(ctx, projectID)
		require.NoError(t, err)
		require.Len(t, members, 2)
		require.Equal(t, a.ID, members[0].ID)
		require.NotNil(t, members[0].Email)
		require.Equal(t, "admin", members[1].Role("member"))

		require.NoError(t, s.Lock(ctx, a.ID))
		require.NoError(t, s.Delete(ctx, a.ID))
		gone, err := s.FindProjectMembership(ctx, projectID, models.User(alice))
		require.NoError(t, err)
		require.Nil(t, gone)
	})

	t.Run("resource memberships: temporary roles, lapsed members and counts", func(t *testing.T) {
		ctx := t.Context()
		orgID := fx.NewOrg(t)
		projectID := fx.NewPamProject(t, orgID)
		folder := models.Resource{Type: models.ResourceFolder, ID: uuid.New()}
		live, lapsed := fx.NewUser(t, orgID, true), fx.NewUser(t, orgID, true)
		groupID := fx.NewGroup(t, orgID, true, nil, nil)

		lm, err := s.Create(ctx, store.NewMembership{OrgID: orgID, ProjectID: projectID, Resource: &folder, Subject: models.User(live)})
		require.NoError(t, err)
		expiry := models.Expiry{Range: "1h", Duration: time.Hour}.StartingAt(now)
		g, err := s.AddRole(ctx, lm.ID, "connector", &expiry)
		require.NoError(t, err)
		require.True(t, g.IsTemporary)
		require.WithinDuration(t, expiry.EndsAt, *g.EndsAt, time.Millisecond)

		old, err := s.Create(ctx, store.NewMembership{OrgID: orgID, ProjectID: projectID, Resource: &folder, Subject: models.User(lapsed)})
		require.NoError(t, err)
		past := models.Expiry{Range: "1h", Duration: time.Hour}.StartingAt(now.Add(-2 * time.Hour))
		_, err = s.AddRole(ctx, old.ID, "admin", &past)
		require.NoError(t, err)
		gm, err := s.Create(ctx, store.NewMembership{OrgID: orgID, ProjectID: projectID, Resource: &folder, Subject: models.Group(groupID)})
		require.NoError(t, err)
		_, err = s.AddRole(ctx, gm.ID, "auditor", nil)
		require.NoError(t, err)

		members, err := s.ListResourceMembers(ctx, projectID, folder)
		require.NoError(t, err)
		require.Len(t, members, 3)
		require.NotNil(t, members[0].ExpiresAt())
		require.Nil(t, members[2].Email)

		n, err := s.CountLiveResourceMembers(ctx, folder, now)
		require.NoError(t, err)
		require.Equal(t, 2, n)
		removed, err := s.DeleteLapsedResourceMembers(ctx, folder, now)
		require.NoError(t, err)
		require.Equal(t, []models.Subject{models.User(lapsed)}, removed)

		found, err := s.FindResourceMembership(ctx, projectID, folder, models.Group(groupID))
		require.NoError(t, err)
		require.Equal(t, gm.ID, found.ID)
		other, err := s.FindResourceMembership(ctx, projectID, models.Resource{Type: models.ResourceAccount, ID: folder.ID}, models.Group(groupID))
		require.NoError(t, err)
		require.Nil(t, other)

		require.NoError(t, s.DeleteResourceMembershipsOf(ctx, projectID, models.Group(groupID)))
		members, err = s.ListResourceMembers(ctx, projectID, folder)
		require.NoError(t, err)
		require.Len(t, members, 1)
	})

	t.Run("org access, groups and access requests", func(t *testing.T) {
		ctx := t.Context()
		orgID := fx.NewOrg(t)
		projectID := fx.NewPamProject(t, orgID)
		active, inactive := fx.NewUser(t, orgID, true), fx.NewUser(t, orgID, false)
		viaGroup := fx.NewUser(t, fx.NewOrg(t), true)
		identity, lostIdentity := fx.NewIdentity(t, orgID, true), fx.NewIdentity(t, orgID, false)
		groupID := fx.NewGroup(t, orgID, true, []uuid.UUID{viaGroup, inactive}, []uuid.UUID{identity})
		deadGroup := fx.NewGroup(t, orgID, false, nil, nil)

		access, err := s.ActiveOrgAccess(ctx, orgID, []uuid.UUID{active, inactive, viaGroup}, []uuid.UUID{identity, lostIdentity})
		require.NoError(t, err)
		require.Equal(t, map[uuid.UUID]bool{active: true, viaGroup: true, identity: true}, access)

		ok, err := s.GroupInOrg(ctx, orgID, groupID)
		require.NoError(t, err)
		require.True(t, ok)
		ok, err = s.GroupInOrg(ctx, orgID, deadGroup)
		require.NoError(t, err)
		require.False(t, ok)

		users, identities, err := s.GroupMembers(ctx, groupID)
		require.NoError(t, err)
		require.ElementsMatch(t, []uuid.UUID{viaGroup, inactive}, users)
		require.Equal(t, []uuid.UUID{identity}, identities)

		fx.AddAccessRequest(t, projectID, active)
		fx.AddAccessRequest(t, projectID, inactive)
		require.NoError(t, s.DeleteAccessRequests(ctx, projectID, active))
		require.Equal(t, 1, fx.AccessRequests(t, projectID))
	})
}
