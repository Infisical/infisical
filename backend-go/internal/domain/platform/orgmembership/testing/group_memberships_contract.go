package orgmembershiptest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
	"github.com/infisical/api/internal/domain/platform/orgmembership/store"
)

// GroupMembershipFixture is an org holding group "alpha" (admin), group "Beta" (member and the custom role
// "viewer") and the roleless group "Gamma"; Foreign is a group linked only to another org.
type GroupMembershipFixture struct {
	Org, Alpha, Beta, Gamma, Foreign uuid.UUID
}

func NewGroupMembershipFixture() GroupMembershipFixture {
	return GroupMembershipFixture{Org: uuid.New(), Alpha: uuid.New(), Beta: uuid.New(), Gamma: uuid.New(), Foreign: uuid.New()}
}

// Seed fills the fake with the fixture.
func (fx GroupMembershipFixture) Seed(f *FakeStore) {
	viewer, viewerName := "viewer", "Viewer"
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.GroupMemberships == nil {
		f.GroupMemberships = map[uuid.UUID][]models.GroupMembership{}
	}
	orgID := fx.Org
	f.GroupMemberships[fx.Org] = []models.GroupMembership{
		{ID: uuid.New(), Group: models.MembershipGroup{ID: fx.Beta, Name: "Beta", Slug: "beta", OrgID: &orgID},
			Roles: []models.GroupRole{{ID: uuid.New(), Role: "member"}, {ID: uuid.New(), Role: "custom", CustomRoleSlug: &viewer, CustomRoleName: &viewerName}}},
		{ID: uuid.New(), Group: models.MembershipGroup{ID: fx.Alpha, Name: "alpha", Slug: "alpha", OrgID: &orgID},
			Roles: []models.GroupRole{{ID: uuid.New(), Role: "admin"}}},
	}
	f.GroupMemberships[uuid.New()] = []models.GroupMembership{
		{ID: uuid.New(), Group: models.MembershipGroup{ID: fx.Foreign, Name: "Foreign", Slug: "foreign"}, Roles: []models.GroupRole{{ID: uuid.New(), Role: "admin"}}},
	}
}

func RunGroupMembershipContract(t *testing.T, s store.Store, fx GroupMembershipFixture) {
	t.Helper()
	ctx := t.Context()
	names := func(ms []models.GroupMembership) []string {
		out := []string{}
		for _, m := range ms {
			out = append(out, m.Group.Name)
		}
		return out
	}

	t.Run("lists role-holding memberships by name", func(t *testing.T) {
		ms, total, err := s.ListGroupMemberships(ctx, fx.Org, models.GroupMembershipFilter{Limit: 100})
		require.NoError(t, err)
		require.Equal(t, 2, total)
		require.Equal(t, []string{"alpha", "Beta"}, names(ms))
		require.Len(t, ms[1].Roles, 2)
	})
	t.Run("descending", func(t *testing.T) {
		ms, _, err := s.ListGroupMemberships(ctx, fx.Org, models.GroupMembershipFilter{Descending: true})
		require.NoError(t, err)
		require.Equal(t, []string{"Beta", "alpha"}, names(ms))
	})
	t.Run("search is case-insensitive", func(t *testing.T) {
		ms, total, err := s.ListGroupMemberships(ctx, fx.Org, models.GroupMembershipFilter{Search: "bet"})
		require.NoError(t, err)
		require.Equal(t, 1, total)
		require.Equal(t, []string{"Beta"}, names(ms))
	})
	t.Run("role filter keeps every role of a match", func(t *testing.T) {
		ms, total, err := s.ListGroupMemberships(ctx, fx.Org, models.GroupMembershipFilter{Roles: []string{"viewer"}})
		require.NoError(t, err)
		require.Equal(t, 1, total)
		require.Equal(t, []string{"Beta"}, names(ms))
		require.Len(t, ms[0].Roles, 2)
	})
	t.Run("pages after counting", func(t *testing.T) {
		ms, total, err := s.ListGroupMemberships(ctx, fx.Org, models.GroupMembershipFilter{Limit: 1, Offset: 1})
		require.NoError(t, err)
		require.Equal(t, 2, total)
		require.Equal(t, []string{"Beta"}, names(ms))
	})
	t.Run("find", func(t *testing.T) {
		m, err := s.FindGroupMembership(ctx, fx.Org, fx.Beta)
		require.NoError(t, err)
		require.NotNil(t, m)
		require.Equal(t, "beta", m.Group.Slug)
		require.Len(t, m.Roles, 2)
		for _, missing := range []uuid.UUID{fx.Gamma, fx.Foreign, uuid.New()} {
			m, err = s.FindGroupMembership(ctx, fx.Org, missing)
			require.NoError(t, err)
			require.Nil(t, m)
		}
	})
}
