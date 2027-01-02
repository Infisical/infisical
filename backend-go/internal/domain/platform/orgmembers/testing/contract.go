package orgmemberstest

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
	"github.com/infisical/api/internal/domain/platform/orgmembers/store"
)

// Seeder writes the rows a contract case reads, through the store's backing storage.
type Seeder interface {
	NewOrg(t *testing.T) uuid.UUID
	// AddMember adds a user with an org membership holding role and returns the membership.
	AddMember(t *testing.T, orgID uuid.UUID, firstName, role string) models.Member
	// AddProject creates a project in the org with one environment and makes the user a member holding role.
	AddProject(t *testing.T, orgID, userID uuid.UUID, name, projectType, role string) models.Project
}

// RunStoreContract is what every member store must do, in memory or on Postgres.
func RunStoreContract(t *testing.T, s store.Store, seed Seeder) {
	ctx := context.Background()

	t.Run("lists an organization's members by name and finds one by id", func(t *testing.T) {
		orgID, otherOrgID := seed.NewOrg(t), seed.NewOrg(t)
		zed := seed.AddMember(t, orgID, "Zed", "member")
		amy := seed.AddMember(t, orgID, "Amy", "admin")
		seed.AddMember(t, otherOrgID, "Bob", "admin")

		members, err := s.ListMembers(ctx, orgID)
		require.NoError(t, err)
		require.Len(t, members, 2)
		require.Equal(t, []uuid.UUID{amy.ID, zed.ID}, []uuid.UUID{members[0].ID, members[1].ID})
		require.Equal(t, "admin", members[0].Role)
		require.Equal(t, orgID, members[0].OrgID)

		found, err := s.FindMember(ctx, zed.ID)
		require.NoError(t, err)
		require.NotNil(t, found)
		require.Equal(t, zed.User.ID, found.User.ID)
		require.NotNil(t, found.Metadata)

		missing, err := s.FindMember(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, missing)
	})

	t.Run("lists a user's projects and project memberships in the org", func(t *testing.T) {
		orgID, otherOrgID := seed.NewOrg(t), seed.NewOrg(t)
		user := seed.AddMember(t, orgID, "Pat", "member")
		seed.AddProject(t, orgID, user.User.ID, "beta", "secret-manager", "viewer")
		seed.AddProject(t, orgID, user.User.ID, "Alpha", "cert-manager", "admin")
		seed.AddProject(t, otherOrgID, user.User.ID, "elsewhere", "secret-manager", "admin")

		projects, err := s.ListActorProjects(ctx, store.ActorUser, user.User.ID, orgID)
		require.NoError(t, err)
		require.Len(t, projects, 2)
		require.Equal(t, "Alpha", projects[0].Name)
		require.Len(t, projects[0].Environments, 1)

		all, err := s.ListProjectMemberships(ctx, models.ProjectMembershipQuery{OrgID: orgID, UserID: user.User.ID})
		require.NoError(t, err)
		require.Equal(t, 2, all.TotalCount)
		require.Equal(t, "Alpha", all.Memberships[0].ProjectName)
		require.Equal(t, "admin", all.Memberships[0].Roles[0].Role)

		limit := 1
		page, err := s.ListProjectMemberships(ctx, models.ProjectMembershipQuery{OrgID: orgID, UserID: user.User.ID,
			Limit: &limit, Offset: 1, Descending: true})
		require.NoError(t, err)
		require.Equal(t, 2, page.TotalCount)
		require.Len(t, page.Memberships, 1)
		require.Equal(t, "Alpha", page.Memberships[0].ProjectName)

		filtered, err := s.ListProjectMemberships(ctx, models.ProjectMembershipQuery{OrgID: orgID, UserID: user.User.ID,
			Search: "alp", ExcludeProjectType: "secret-manager"})
		require.NoError(t, err)
		require.Equal(t, 1, filtered.TotalCount)

		past, err := s.ListProjectMemberships(ctx, models.ProjectMembershipQuery{OrgID: orgID, UserID: user.User.ID,
			Limit: &limit, Offset: 5})
		require.NoError(t, err)
		require.Equal(t, 2, past.TotalCount)
		require.Empty(t, past.Memberships)
	})
}
