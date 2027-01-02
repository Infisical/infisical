package projectmembertest

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/store"
)

// Fixtures seeds the rows the project member store reads.
type Fixtures interface {
	NewOrg() uuid.UUID
	NewProject(orgID uuid.UUID) string
	NewUser(username string) uuid.UUID
	NewGhostUser() uuid.UUID
	NewIdentity(orgID uuid.UUID, name string) uuid.UUID
	// AddMember makes the user a member of the project with those built-in roles and returns
	// the membership ID.
	AddMember(projectID string, userID uuid.UUID, roles ...string) uuid.UUID
	// GrantCustomRole creates a custom role with that slug and grants it to the membership.
	GrantCustomRole(membershipID uuid.UUID, slug string)
	// AddOrgMember gives the user their own membership in the organization.
	AddOrgMember(orgID, userID uuid.UUID, active bool)
	OrgMemberID(orgID, userID uuid.UUID) uuid.UUID
	// AddOrgMemberViaGroup puts the user in a new group that is an active organization member.
	AddOrgMemberViaGroup(orgID, userID uuid.UUID)
	AddAlias(orgID, userID uuid.UUID, kind, identifier string)
}

// RunStoreContract is what every store.Store must do.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Run("identity memberships", func(t *testing.T) {
		ctx := t.Context()
		org := fx.NewOrg()
		project := fx.NewProject(org)
		id := fx.NewIdentity(org, "Deploy Bot")
		actor := access.Actor{Kind: access.ActorIdentity, ID: id}
		orgMember, err := access.NewMembership(access.NewMembershipInput{Scope: access.OrgScope(org), Actor: actor, Roles: []access.RoleInput{{Role: "member"}}}, time.Now())
		require.NoError(t, err)
		require.NoError(t, s.InsertMembership(ctx, orgMember))
		active, err := s.IdentityHasOrgAccess(ctx, org, id)
		require.NoError(t, err)
		require.True(t, active)
		identity, err := s.FindIdentity(ctx, id)
		require.NoError(t, err)
		require.Equal(t, "Deploy Bot", identity.Name)
		scope := access.ProjectScope(org, project)
		m, err := access.NewMembership(access.NewMembershipInput{Scope: scope, Actor: actor, Roles: []access.RoleInput{{Role: "viewer"}}}, time.Now())
		require.NoError(t, err)
		require.NoError(t, s.InsertMembership(ctx, m))
		byID, err := s.IdentityMembershipByID(ctx, m.ID())
		require.NoError(t, err)
		require.Equal(t, actor, byID.Actor())
		byActor, err := s.IdentityMember(ctx, scope, id)
		require.NoError(t, err)
		require.Equal(t, m.ID(), byActor.ID())
		require.NoError(t, byActor.ChangeRoles([]access.RoleInput{{Role: "member"}}, nil, time.Now()))
		_, err = s.SaveMembership(ctx, byActor)
		require.NoError(t, err)
		rows, count, err := s.ListIdentityMembers(ctx, org, project, nil, models.IdentityPage{Search: "BOT", Limit: 1})
		require.NoError(t, err)
		require.Equal(t, 1, count)
		require.Len(t, rows, 1)
		require.Equal(t, m.ID(), rows[0].Membership.ID)
		require.Equal(t, "member", rows[0].Roles[0].Role)
		require.Empty(t, rows[0].Identity.AuthMethods)
		require.NoError(t, s.DeleteMembers(ctx, []uuid.UUID{m.ID()}))
		rows, count, err = s.ListIdentityMembers(ctx, org, project, &id, models.IdentityPage{})
		require.NoError(t, err)
		require.Empty(t, rows)
		require.Zero(t, count)
	})
	ctx := t.Context()
	org := fx.NewOrg()
	projectID, other := fx.NewProject(org), fx.NewProject(org)
	bobName := "bob-" + uuid.NewString()
	alice, bob, roleless, ghost := fx.NewUser("alice-"+uuid.NewString()), fx.NewUser(bobName), fx.NewUser("carol-"+uuid.NewString()), fx.NewGhostUser()
	aliceMembership := fx.AddMember(projectID, alice, "admin")
	bobMembership := fx.AddMember(projectID, bob, "viewer")
	fx.GrantCustomRole(bobMembership, "deployer")
	fx.AddMember(projectID, roleless)
	fx.AddMember(projectID, ghost, "admin")
	fx.AddMember(other, alice, "member")

	t.Run("project member mutations", func(t *testing.T) {
		org := fx.NewOrg()
		projectID := fx.NewProject(org)
		name := "mutation-" + uuid.NewString()
		id := fx.NewUser(name)
		fx.AddOrgMember(org, id, true)
		targets, err := s.FindInviteTargets(ctx, org, []string{name, "missing-" + uuid.NewString()})
		require.NoError(t, err)
		require.Len(t, targets, 2)
		require.Equal(t, id, targets[0].User.ID)
		require.True(t, targets[0].ActiveAccess)
		require.Nil(t, targets[1].User)
		orgMembers, err := s.FindOrgMembers(ctx, org, []uuid.UUID{fx.OrgMemberID(org, id), uuid.New()})
		require.NoError(t, err)
		require.Len(t, orgMembers, 1)
		require.Equal(t, id, orgMembers[0].Actor().ID)
		scope := access.ProjectScope(org, projectID)
		found, err := s.FindProjectMembers(ctx, scope, []uuid.UUID{id})
		require.NoError(t, err)
		require.Empty(t, found)
		m, err := access.NewMembership(access.NewMembershipInput{Scope: scope,
			Actor: access.Actor{Kind: access.ActorUser, ID: id}, Roles: []access.RoleInput{{Role: "member"}},
		}, time.Now().UTC())
		require.NoError(t, err)
		require.NoError(t, s.InsertMembership(ctx, m))
		found, err = s.FindProjectMembers(ctx, scope, []uuid.UUID{id})
		require.NoError(t, err)
		require.Len(t, found, 1)
		require.Equal(t, m.ID(), found[0].ID())
		hasGroup, err := s.HasGroupProjectAccess(ctx, projectID, id)
		require.NoError(t, err)
		require.False(t, hasGroup)
		require.NoError(t, s.InsertLegacyProjectKey(ctx, projectID, alice, id, models.LegacyProjectKey{EncryptedKey: "encoded", Nonce: "nonce"}))
		require.NoError(t, s.DeleteMembers(ctx, []uuid.UUID{m.ID()}))
		found, err = s.FindProjectMembers(ctx, scope, []uuid.UUID{id})
		require.NoError(t, err)
		require.Empty(t, found)
	})

	t.Run("updates direct membership without affecting another project", func(t *testing.T) {
		project, err := s.FindProject(ctx, other)
		require.NoError(t, err)
		require.Equal(t, org, project.OrgID)
		user, err := s.FindUser(ctx, alice)
		require.NoError(t, err)
		require.Equal(t, alice, user.ID)
		member, err := s.FindDirectMembership(ctx, project.Scope(), alice)
		require.NoError(t, err)
		require.NotNil(t, member)
		now := time.Now().UTC().Truncate(time.Second)
		require.NoError(t, member.ChangeRoles([]access.RoleInput{
			{Role: "viewer"}, {Role: "admin", IsTemporary: true, TemporaryRange: "1h", TemporaryAccessStartTime: &now},
		}, nil, now))
		saved, err := s.SaveMembership(ctx, member)
		require.NoError(t, err)
		require.ElementsMatch(t, []string{"viewer", "admin"}, saved.BoundedRoleSlugs(now))
		admins, err := s.CountAdminHolders(ctx, project.Scope(), nil, now)
		require.NoError(t, err)
		require.Equal(t, 1, admins)
		stillAdmin, err := s.FindDirectMembership(ctx, access.ProjectScope(org, projectID), alice)
		require.NoError(t, err)
		require.Equal(t, []string{"admin"}, stillAdmin.BoundedRoleSlugs(now))
	})

	t.Run("federated identifiers respect username precedence and org scope", func(t *testing.T) {
		identifier := "IdP-" + uuid.NewString()
		fx.AddAlias(org, bob, "oidc", identifier)
		fx.AddAlias(org, bob, "saml", identifier)
		fx.AddAlias(fx.NewOrg(), alice, "saml", identifier)
		fx.AddAlias(org, alice, "github", identifier)
		fx.AddAlias(org, alice, "saml", bobName)

		for _, row := range []struct{ identifier, want string }{
			{identifier, bobName}, {bobName, bobName}, {"unknown", "unknown"}, {"", ""},
		} {
			got, ambiguous, err := s.FindFederatedUsername(ctx, projectID, row.identifier)
			if got != row.want || ambiguous || err != nil {
				t.Fatalf("FindFederatedUsername(%q) = %q, %t, %v", row.identifier, got, ambiguous, err)
			}
		}
		fx.AddAlias(org, alice, "ldap", identifier)
		if _, ambiguous, err := s.FindFederatedUsername(ctx, projectID, identifier); !ambiguous || err != nil {
			t.Fatalf("expected ambiguity; got %t, %v", ambiguous, err)
		}
	})

	t.Run("ListByProject returns members with roles, oldest first", func(t *testing.T) {
		memberships, err := s.ListByProject(ctx, org, projectID)
		if err != nil {
			t.Fatal(err)
		}
		ids := make([]uuid.UUID, 0, len(memberships))
		for i := range memberships {
			ids = append(ids, memberships[i].ID)
		}
		if !slices.Equal(ids, []uuid.UUID{aliceMembership, bobMembership}) {
			t.Fatalf("got %v, want alice then bob (no ghost, no roleless)", ids)
		}
		first := memberships[0]
		if first.ProjectID != projectID || first.User.ID != alice || len(first.Roles) != 1 || first.Roles[0].Role != "admin" || first.Roles[0].CustomRoleID != nil {
			t.Fatalf("unexpected membership %+v", first)
		}
		roles := memberships[1].Roles
		if len(roles) != 2 || roles[1].Role != "custom" || roles[1].CustomRoleID == nil || roles[1].CustomRoleSlug == nil || *roles[1].CustomRoleSlug != "deployer" {
			t.Fatalf("unexpected roles %+v", roles)
		}
		if foreign, err := s.ListByProject(ctx, fx.NewOrg(), projectID); err != nil || len(foreign) != 0 {
			t.Fatalf("another organization lists %v, %v", foreign, err)
		}
	})

	t.Run("FindByUser", func(t *testing.T) {
		found, err := s.FindByUser(ctx, org, projectID, bob)
		if err != nil || found == nil || found.ID != bobMembership || len(found.Roles) != 2 {
			t.Fatalf("got %+v, %v", found, err)
		}
		for what, userID := range map[string]uuid.UUID{"ghost": ghost, "roleless": roleless, "unknown": uuid.New()} {
			if got, err := s.FindByUser(ctx, org, projectID, userID); err != nil || got != nil {
				t.Fatalf("%s: got %+v, %v; want nil, nil", what, got, err)
			}
		}
		if got, err := s.FindByUser(ctx, org, other, bob); err != nil || got != nil {
			t.Fatalf("other project: got %+v, %v", got, err)
		}
	})

	t.Run("FindByUsername", func(t *testing.T) {
		found, err := s.FindByUsername(ctx, projectID, bobName)
		if err != nil || found == nil || found.ID != bobMembership || len(found.Roles) != 2 {
			t.Fatalf("got %+v, %v", found, err)
		}
		for what, lookup := range map[string][2]string{"other project": {other, bobName}, "unknown user": {projectID, "nobody-" + uuid.NewString()}} {
			if got, err := s.FindByUsername(ctx, lookup[0], lookup[1]); err != nil || got != nil {
				t.Fatalf("%s: got %+v, %v; want nil, nil", what, got, err)
			}
		}
	})

	t.Run("FindMemberUserID", func(t *testing.T) {
		userID, err := s.FindMemberUserID(ctx, org, aliceMembership)
		if err != nil || userID == nil || *userID != alice {
			t.Fatalf("got %v, %v", userID, err)
		}
		for what, lookup := range map[string][2]uuid.UUID{"another organization": {fx.NewOrg(), aliceMembership}, "unknown": {org, uuid.New()}} {
			if got, err := s.FindMemberUserID(ctx, lookup[0], lookup[1]); err != nil || got != nil {
				t.Fatalf("%s: got %v, %v; want nil, nil", what, got, err)
			}
		}
	})

	t.Run("FindProjectOrgID", func(t *testing.T) {
		got, err := s.FindProjectOrgID(ctx, projectID)
		if err != nil || got == nil || *got != org {
			t.Fatalf("got %v, %v", got, err)
		}
		if got, err := s.FindProjectOrgID(ctx, uuid.NewString()); err != nil || got != nil {
			t.Fatalf("unknown project: got %v, %v; want nil, nil", got, err)
		}
	})

	t.Run("ListAvailableUsers", func(t *testing.T) {
		newUser := func(name string) uuid.UUID { return fx.NewUser(name + "-" + uuid.NewString()) }
		direct, viaGroup, inactive, inactiveWithGroup, outsider := newUser("a-direct"), newUser("b-group"), newUser("c-inactive"), newUser("d-inactive-group"), newUser("e-outsider")
		fx.AddOrgMember(org, direct, true)
		fx.AddOrgMemberViaGroup(org, viaGroup)
		fx.AddOrgMember(org, inactive, false)
		fx.AddOrgMember(org, inactiveWithGroup, false)
		fx.AddOrgMemberViaGroup(org, inactiveWithGroup)
		fx.AddOrgMember(fx.NewOrg(), outsider, true)
		for _, member := range []uuid.UUID{alice, bob, roleless, ghost} {
			fx.AddOrgMember(org, member, true)
		}

		users, err := s.ListAvailableUsers(ctx, org, projectID)
		if err != nil {
			t.Fatal(err)
		}
		ids := make([]uuid.UUID, 0, len(users))
		for _, u := range users {
			ids = append(ids, u.ID)
		}
		// alice, bob and the roleless member are already in the project; the ghost never shows.
		if !slices.Equal(ids, []uuid.UUID{direct, viaGroup}) {
			t.Fatalf("got %v, want the direct member then the group member", users)
		}
		if users[0].Email == nil || users[0].Username == "" {
			t.Fatalf("user fields not loaded: %+v", users[0])
		}
	})
}
