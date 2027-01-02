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
}

// RunStoreContract is what every store.Store must do.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := t.Context()
	org := fx.NewOrg()
	projectID, other := fx.NewProject(org), fx.NewProject(org)
	alice, bob, roleless, ghost := fx.NewUser("alice-"+uuid.NewString()), fx.NewUser("bob-"+uuid.NewString()), fx.NewUser("carol-"+uuid.NewString()), fx.NewGhostUser()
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
}
