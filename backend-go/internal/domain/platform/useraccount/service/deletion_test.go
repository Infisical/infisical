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
)

type fakeDeletionFacts struct {
	signInOrgs []string
	trees      []service.OrgTree
	hasOther   map[string]bool
	lastAdmin  []models.AdminOrg
}

func (f *fakeDeletionFacts) ListSignInOrgIDs(context.Context, string) ([]string, error) {
	return f.signInOrgs, nil
}

func (f *fakeDeletionFacts) ListRootOrgTrees(context.Context, []string) ([]service.OrgTree, error) {
	return f.trees, nil
}

func (f *fakeDeletionFacts) HasOtherSignInUser(_ context.Context, orgIDs []string, _ string) (bool, error) {
	return f.hasOther[orgIDs[0]], nil
}

func (f *fakeDeletionFacts) ListOrgsWhereLastAdmin(context.Context, string) ([]models.AdminOrg, error) {
	return f.lastAdmin, nil
}

func TestGetDeletionEligibility(t *testing.T) {
	ctx := context.Background()
	newService := func(facts *fakeDeletionFacts, serverAdmin bool) (*service.Service, string) {
		fake := useraccounttest.NewFakeStore()
		userID := uuid.NewString()
		rec, keys := useraccounttest.ContractUser(userID)
		rec.SuperAdmin = &serverAdmin
		fake.Seed(rec, keys)
		return service.New(ctx, slog.New(slog.DiscardHandler), &service.Deps{Store: fake, Deletion: facts}), userID
	}

	t.Run("lists root orgs nobody else can sign in to and blocking admin orgs", func(t *testing.T) {
		facts := &fakeDeletionFacts{
			signInOrgs: []string{"solo", "shared"},
			trees: []service.OrgTree{
				{ID: "solo", Name: "Solo", OrgIDs: []string{"solo", "solo-sub"}},
				{ID: "shared", Name: "Shared", OrgIDs: []string{"shared"}},
			},
			hasOther:  map[string]bool{"shared": true},
			lastAdmin: []models.AdminOrg{{ID: "solo-sub", Name: "Sub", RootOrgID: "solo"}, {ID: "shared", Name: "Shared"}},
		}
		svc, userID := newService(facts, false)
		d, err := svc.GetDeletionEligibility(ctx, userID)
		require.NoError(t, err)
		require.False(t, d.CanDelete())
		require.False(t, d.IsOnlyServerAdmin())
		require.Equal(t, []models.DeletionOrg{{ID: "solo", Name: "Solo"}}, d.LastMemberOrgs())
		require.Equal(t, []models.DeletionOrg{{ID: "shared", Name: "Shared"}}, d.LastAdminOrgs())
	})

	t.Run("the only server admin is flagged", func(t *testing.T) {
		svc, userID := newService(&fakeDeletionFacts{}, true)
		d, err := svc.GetDeletionEligibility(ctx, userID)
		require.NoError(t, err)
		require.True(t, d.IsOnlyServerAdmin())
		require.False(t, d.CanDelete())
		require.Empty(t, d.LastMemberOrgs())
	})

	t.Run("a user with no orgs can delete", func(t *testing.T) {
		svc, userID := newService(&fakeDeletionFacts{}, false)
		d, err := svc.GetDeletionEligibility(ctx, userID)
		require.NoError(t, err)
		require.True(t, d.CanDelete())
	})
}
