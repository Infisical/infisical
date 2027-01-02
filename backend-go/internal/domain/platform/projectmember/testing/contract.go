package projectmembertest

import (
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmember/store"
)

// Fixtures seeds the rows the project member store reads.
type Fixtures interface {
	NewOrg() uuid.UUID
	NewProject(orgID uuid.UUID) string
	NewUser(username string) uuid.UUID
	NewGhostUser() uuid.UUID
	// AddMember makes the user a member of the project with those built-in roles and returns
	// the membership ID.
	AddMember(projectID string, userID uuid.UUID, roles ...string) uuid.UUID
	// GrantCustomRole creates a custom role with that slug and grants it to the membership.
	GrantCustomRole(membershipID uuid.UUID, slug string)
	// AddOrgMember gives the user their own membership in the organization.
	AddOrgMember(orgID, userID uuid.UUID, active bool)
	// AddOrgMemberViaGroup puts the user in a new group that is an active organization member.
	AddOrgMemberViaGroup(orgID, userID uuid.UUID)
}

// RunStoreContract is what every store.Store must do.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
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
