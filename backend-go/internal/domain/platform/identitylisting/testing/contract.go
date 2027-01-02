package identitylistingtest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/identitylisting/models"
	"github.com/infisical/api/internal/domain/platform/identitylisting/store"
)

// Membership is a fixture: an identity's row at the org, or at ProjectID when set.
type Membership struct {
	OrgID               uuid.UUID
	ProjectID           *string
	IdentityID          uuid.UUID
	Roles               []string
	LastLoginTime       *time.Time
	LastLoginAuthMethod *string
}

type Seeder interface {
	NewOrg(t *testing.T) uuid.UUID
	NewProject(t *testing.T, orgID uuid.UUID) string
	NewIdentity(t *testing.T, orgID uuid.UUID) uuid.UUID
	AddMembership(t *testing.T, m Membership) uuid.UUID
}

func ids(memberships []models.Membership) []uuid.UUID {
	out := make([]uuid.UUID, 0, len(memberships))
	for _, m := range memberships {
		out = append(out, m.ID)
	}
	return out
}

func RunStoreContract(t *testing.T, s store.Store, seed Seeder) {
	t.Run("lists the org and chosen project rows with roles in assignment order", func(t *testing.T) {
		orgID, otherOrg := seed.NewOrg(t), seed.NewOrg(t)
		projectA, projectB := seed.NewProject(t, orgID), seed.NewProject(t, orgID)
		first, second := seed.NewIdentity(t, orgID), seed.NewIdentity(t, orgID)
		orgRow := seed.AddMembership(t, Membership{OrgID: orgID, IdentityID: first, Roles: []string{"admin", "member"}})
		roleless := seed.AddMembership(t, Membership{OrgID: orgID, IdentityID: second})
		inA := seed.AddMembership(t, Membership{OrgID: orgID, ProjectID: &projectA, IdentityID: first, Roles: []string{"viewer"}})
		inB := seed.AddMembership(t, Membership{OrgID: orgID, ProjectID: &projectB, IdentityID: second, Roles: []string{"admin"}})
		seed.AddMembership(t, Membership{OrgID: otherOrg, IdentityID: seed.NewIdentity(t, otherOrg), Roles: []string{"admin"}})
		ctx := t.Context()

		got, err := s.ListScopeMemberships(ctx, models.ScopeQuery{OrgID: orgID, IncludeOrg: true})
		require.NoError(t, err)
		require.ElementsMatch(t, []uuid.UUID{orgRow, roleless}, ids(got))
		for _, m := range got {
			if m.ID == orgRow {
				require.Len(t, m.Roles, 2)
				require.Equal(t, "admin", m.Roles[0].Role)
				require.Equal(t, models.ScopeOrganization, m.Scope)
			} else {
				require.Empty(t, m.Roles)
			}
		}

		got, err = s.ListScopeMemberships(ctx, models.ScopeQuery{OrgID: orgID, ProjectIDs: []string{projectA}})
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{inA}, ids(got))
		require.Equal(t, projectA, *got[0].ProjectID)

		got, err = s.ListScopeMemberships(ctx, models.ScopeQuery{OrgID: orgID, AllProjects: true, IdentityID: &second})
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{inB}, ids(got))

		got, err = s.ListScopeMemberships(ctx, models.ScopeQuery{OrgID: orgID})
		require.NoError(t, err)
		require.Empty(t, got)
	})

	t.Run("reads only logins stamped on org rows", func(t *testing.T) {
		orgID := seed.NewOrg(t)
		project := seed.NewProject(t, orgID)
		identity, never := seed.NewIdentity(t, orgID), seed.NewIdentity(t, orgID)
		at := time.Now().UTC().Truncate(time.Millisecond)
		method := "universal-auth"
		seed.AddMembership(t, Membership{OrgID: orgID, IdentityID: identity, Roles: []string{"member"}, LastLoginTime: &at, LastLoginAuthMethod: &method})
		seed.AddMembership(t, Membership{OrgID: orgID, ProjectID: &project, IdentityID: never, Roles: []string{"admin"}, LastLoginTime: &at})
		seed.AddMembership(t, Membership{OrgID: orgID, IdentityID: never, Roles: []string{"member"}})

		logins, err := s.ListOrgLogins(t.Context(), []uuid.UUID{orgID}, []uuid.UUID{identity, never})
		require.NoError(t, err)
		require.Len(t, logins, 1)
		require.Equal(t, identity, logins[0].IdentityID)
		require.True(t, at.Equal(logins[0].Time))
		require.Equal(t, method, *logins[0].AuthMethod)

		logins, err = s.ListOrgLogins(t.Context(), nil, []uuid.UUID{identity})
		require.NoError(t, err)
		require.Empty(t, logins)
	})
}
