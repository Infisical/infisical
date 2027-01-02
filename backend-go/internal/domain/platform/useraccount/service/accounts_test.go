package service_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/domain/platform/useraccount/service"
	useraccounttest "github.com/infisical/api/internal/domain/platform/useraccount/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeMemberships struct {
	orgs             map[string][]service.OrgRef
	reaching         []service.OrgMembership
	directProjects   map[string]bool
	saved            map[string][]string
	groups           []service.Group
	groupLookupsUser string
}

func (f *fakeMemberships) ListUserOrgs(_ context.Context, userID string, _ pgtx.ReadFrom) ([]service.OrgRef, error) {
	return f.orgs[userID], nil
}

func (f *fakeMemberships) FindOrgMembershipsReaching(context.Context, string, string) ([]service.OrgMembership, error) {
	return f.reaching, nil
}

func (f *fakeMemberships) FilterDirectProjectMemberships(_ context.Context, _, _ string, projectIDs []string) ([]string, error) {
	kept, seen := []string{}, map[string]bool{}
	for _, id := range projectIDs {
		if f.directProjects[id] && !seen[id] {
			seen[id] = true
			kept = append(kept, id)
		}
	}
	return kept, nil
}

func (f *fakeMemberships) SaveProjectFavorites(_ context.Context, membershipID string, projectIDs []string) error {
	f.saved[membershipID] = projectIDs
	return nil
}

func (f *fakeMemberships) FindUserGroupsInOrg(_ context.Context, _, userID string) ([]service.Group, error) {
	f.groupLookupsUser = userID
	return f.groups, nil
}

type memberReadAccess struct{ err error }

func (a memberReadAccess) AssertMemberRead(context.Context, *auth.Identity) error { return a.err }

func newAccountsService(t *testing.T, memberships *fakeMemberships, access memberReadAccess) (*service.Service, *useraccounttest.FakeStore, string) {
	t.Helper()
	fake := useraccounttest.NewFakeStore()
	id := uuid.NewString()
	fake.Seed(useraccounttest.ContractUser(id))
	if memberships.saved == nil {
		memberships.saved = map[string][]string{}
	}
	svc := service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{Store: fake, Memberships: memberships, MemberRead: access})
	return svc, fake, id
}

func TestListAccountsWithEmail(t *testing.T) {
	ctx := context.Background()
	memberships := &fakeMemberships{}
	svc, fake, id := newAccountsService(t, memberships, memberReadAccess{})
	contractUser, keys := useraccounttest.ContractUser(id)
	otherID := uuid.NewString()
	other := models.Record{ID: otherID, Email: contractUser.Email, Username: "other-" + *contractUser.Email, CreatedAt: contractUser.CreatedAt.Add(1)}
	fake.Seed(other, keys)
	memberships.orgs = map[string][]service.OrgRef{
		otherID: {{ID: "o1", Name: "One", Slug: "one"}, {ID: "o2", Name: "One again", Slug: "one"}, {ID: "o3", Name: "Three", Slug: "three"}},
	}

	accounts, err := svc.ListAccountsWithEmail(ctx, id, *contractUser.Email)
	require.NoError(t, err)
	require.Len(t, accounts, 2)
	byID := map[string]service.DuplicateAccount{}
	for _, account := range accounts {
		byID[account.User.ID()] = account
	}
	require.True(t, byID[id].IsMyAccount)
	require.Empty(t, byID[id].Organizations)
	require.False(t, byID[otherID].IsMyAccount)
	require.Equal(t, []service.OrgRef{{ID: "o1", Name: "One", Slug: "one"}, {ID: "o3", Name: "Three", Slug: "three"}}, byID[otherID].Organizations)
}

func TestProjectFavorites(t *testing.T) {
	ctx := context.Background()

	t.Run("refuses a user outside the org", func(t *testing.T) {
		memberships := &fakeMemberships{}
		svc, _, id := newAccountsService(t, memberships, memberReadAccess{})
		_, err := svc.GetProjectFavorites(ctx, "org", id)
		requireRefused(t, err, 403, "PermissionDenied", "User does not belong in the organization.")
		_, err = svc.SetProjectFavorites(ctx, "org", id, []string{"p1"})
		requireRefused(t, err, 403, "PermissionDenied", "User does not belong in the organization.")
		require.Empty(t, memberships.saved)
	})

	t.Run("a group-only member reads none and cannot pin", func(t *testing.T) {
		memberships := &fakeMemberships{reaching: []service.OrgMembership{{ID: "g", ViaGroup: true, ProjectFavorites: []string{"x"}}}}
		svc, _, id := newAccountsService(t, memberships, memberReadAccess{})
		favorites, err := svc.GetProjectFavorites(ctx, "org", id)
		require.NoError(t, err)
		require.Equal(t, []string{}, favorites)
		_, err = svc.SetProjectFavorites(ctx, "org", id, []string{"p1"})
		requireRefused(t, err, 403, "PermissionDenied", "Project favorites can only be updated when you have direct membership in the organization.")
		require.Empty(t, memberships.saved)
	})

	t.Run("pins only the projects the user directly belongs to", func(t *testing.T) {
		memberships := &fakeMemberships{
			reaching:       []service.OrgMembership{{ID: "g", ViaGroup: true}, {ID: "own"}},
			directProjects: map[string]bool{"p1": true, "p3": true},
		}
		svc, _, id := newAccountsService(t, memberships, memberReadAccess{})
		favorites, err := svc.SetProjectFavorites(ctx, "org", id, []string{"p3", "p2", "p1", "p3"})
		require.NoError(t, err)
		require.Equal(t, []string{"p3", "p1"}, favorites)
		require.Equal(t, []string{"p3", "p1"}, memberships.saved["own"])

		memberships.reaching[1].ProjectFavorites = favorites
		got, err := svc.GetProjectFavorites(ctx, "org", id)
		require.NoError(t, err)
		require.Equal(t, []string{"p3", "p1"}, got)
	})
}

func TestListUserGroups(t *testing.T) {
	ctx := context.Background()
	orgID := uuid.New()

	t.Run("404 for an unknown username", func(t *testing.T) {
		svc, _, id := newAccountsService(t, &fakeMemberships{}, memberReadAccess{})
		_, err := svc.ListUserGroups(ctx, &auth.Identity{ActorID: uuid.MustParse(id), OrgID: orgID}, "nobody")
		requireRefused(t, err, 404, "User with username 'nobody' not found", "The requested entity is not found")
	})

	t.Run("own groups need no permission", func(t *testing.T) {
		memberships := &fakeMemberships{groups: []service.Group{{ID: "g1", Name: "G", Slug: "g", OrgID: orgID.String()}}}
		svc, _, id := newAccountsService(t, memberships, memberReadAccess{err: errutil.Forbidden("denied")})
		contractUser, _ := useraccounttest.ContractUser(id)
		groups, err := svc.ListUserGroups(ctx, &auth.Identity{ActorID: uuid.MustParse(id), OrgID: orgID}, contractUser.Username)
		require.NoError(t, err)
		require.Len(t, groups, 1)
		require.Equal(t, id, memberships.groupLookupsUser)
	})

	t.Run("another user's groups need Member read", func(t *testing.T) {
		memberships := &fakeMemberships{}
		svc, _, id := newAccountsService(t, memberships, memberReadAccess{err: errutil.Forbidden("denied").WithName("PermissionDenied")})
		contractUser, _ := useraccounttest.ContractUser(id)
		_, err := svc.ListUserGroups(ctx, &auth.Identity{ActorID: uuid.New(), OrgID: orgID}, contractUser.Username)
		requireRefused(t, err, 403, "PermissionDenied", "denied")
		require.Empty(t, memberships.groupLookupsUser)
	})
}
