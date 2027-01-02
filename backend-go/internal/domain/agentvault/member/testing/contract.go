package membertest

import (
	"context"
	"testing"

	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/domain/agentvault/member/store"
)

// TB is the part of testing.TB fixtures use.
type TB interface {
	Helper()
	Fatalf(format string, args ...any)
}

// Fixtures seed the org and project rows a member store reads but does not own.
type Fixtures interface {
	// Scope returns a new org and an Agent Vault project in it.
	Scope(t TB) (orgID, projectID string)
	// OrgActor adds an active org member; a user's name is its username and email.
	OrgActor(t TB, orgID string, kind models.Type, name string) string
	AddToProject(t TB, orgID, projectID, actorID, role string)
	// GrantOn gives the actor a grant on one of the project's resources.
	GrantOn(t TB, orgID, projectID, resourceType, resourceID, actorID string)
	// NameInDelegation gives a project-member identity a selected delegation naming a project member, and returns it.
	NameInDelegation(t TB, orgID, projectID, identityID, subjectID string) string
}

// RunStoreContract checks behavior every Store must share.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()
	org, project := fx.Scope(t)
	alice := fx.OrgActor(t, org, models.TypeUser, "alice@example.com")
	bob := fx.OrgActor(t, org, models.TypeUser, "bob@example.com")
	devs := fx.OrgActor(t, org, models.TypeGroup, "devs")
	bot := fx.OrgActor(t, org, models.TypeMachineIdentity, "bot")
	fx.AddToProject(t, org, project, alice, "admin")
	fx.AddToProject(t, org, project, devs, "member")
	filter := func(search string, types ...models.Type) store.ListFilter {
		if len(types) == 0 {
			types = models.AllTypes
		}
		return store.ListFilter{ProjectID: project, OrgID: org, Types: types, Search: search, Limit: 20}
	}

	t.Run("members are listed by name with their role", func(t *testing.T) {
		members, total, err := s.ListMembers(ctx, filter(""))
		if err != nil || total != 2 || len(members) != 2 {
			t.Fatalf("members = %+v, %d, %v", members, total, err)
		}
		if members[0].ID != alice || members[0].Role != "admin" || !members[0].IsActive || members[1].ID != devs || members[1].Name != "devs" {
			t.Fatalf("members = %+v", members)
		}
	})

	t.Run("filters by kind and search", func(t *testing.T) {
		if members, total, _ := s.ListMembers(ctx, filter("", models.TypeGroup)); total != 1 || members[0].ID != devs {
			t.Fatalf("groups = %+v", members)
		}
		if members, total, _ := s.ListMembers(ctx, filter("ALI")); total != 1 || members[0].ID != alice {
			t.Fatalf("search = %+v", members)
		}
		if _, total, _ := s.ListMembers(ctx, filter("%")); total != 0 {
			t.Fatal("search is not literal")
		}
	})

	t.Run("a grant's candidates leave out its holders", func(t *testing.T) {
		resourceID := "11111111-1111-4111-8111-111111111111"
		fx.GrantOn(t, org, project, "agent-vault-skill", resourceID, devs)
		f := filter("")
		f.ExcludeGrantOn = &store.GrantOn{ResourceType: "agent-vault-skill", ResourceID: resourceID}
		members, total, err := s.ListMembers(ctx, f)
		if err != nil || total != 1 || members[0].ID != alice {
			t.Fatalf("candidates = %+v, %d, %v", members, total, err)
		}
		f.ExcludeGrantOn.ResourceID = "22222222-2222-4222-8222-222222222222"
		if _, total, _ := s.ListMembers(ctx, f); total != 2 {
			t.Fatalf("another resource's candidates = %d", total)
		}
	})

	t.Run("a delegation's candidates leave out whom it names", func(t *testing.T) {
		robot := fx.OrgActor(t, org, models.TypeMachineIdentity, "robot")
		fx.AddToProject(t, org, project, robot, "member")
		delegation := fx.NameInDelegation(t, org, project, robot, devs)
		f := filter("", models.TypeUser, models.TypeGroup)
		f.ExcludeDelegationID = delegation
		members, total, err := s.ListMembers(ctx, f)
		if err != nil || total != 1 || members[0].ID != alice {
			t.Fatalf("candidates = %+v, %d, %v", members, total, err)
		}
	})

	t.Run("available leaves out members", func(t *testing.T) {
		actors, total, err := s.ListAvailable(ctx, filter(""))
		if err != nil || total != 2 || actors[0].ID != bob || actors[1].ID != bot || actors[1].OrgID == nil || actors[1].IsManagedByAgentVault {
			t.Fatalf("available = %+v, %d, %v", actors, total, err)
		}
		page := filter("")
		page.Limit, page.Offset = 1, 1
		if actors, total, _ := s.ListAvailable(ctx, page); total != 2 || len(actors) != 1 || actors[0].ID != bot {
			t.Fatalf("page = %+v", actors)
		}
		if actors, _, _ := s.ListAvailable(ctx, filter("", models.TypeGroup)); len(actors) != 0 {
			t.Fatalf("groups = %+v", actors)
		}
	})

	t.Run("changes", func(t *testing.T) { runChangeContract(t, s, fx) })
}

func runChangeContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()
	org, project := fx.Scope(t)
	admin := fx.OrgActor(t, org, models.TypeUser, "admin-"+project+"@example.com")
	carol := fx.OrgActor(t, org, models.TypeUser, "carol-"+project+"@example.com")
	ops := fx.OrgActor(t, org, models.TypeGroup, "ops")
	robot := fx.OrgActor(t, org, models.TypeMachineIdentity, "robot")
	fx.AddToProject(t, org, project, admin, models.RoleAdmin)
	adminRef := models.Ref{Type: models.TypeUser, ID: admin}
	carolRef := models.Ref{Type: models.TypeUser, ID: carol}
	opsRef := models.Ref{Type: models.TypeGroup, ID: ops}
	robotRef := models.Ref{Type: models.TypeMachineIdentity, ID: robot}

	t.Run("resolves usernames and names actors", func(t *testing.T) {
		byName, err := s.UserIDsByUsername(ctx, []string{"carol-" + project + "@example.com", "nobody-" + project})
		if err != nil || len(byName) != 1 || byName["carol-"+project+"@example.com"] != carol {
			t.Fatalf("byName = %v, %v", byName, err)
		}
		names, err := s.ActorNames(ctx, []models.Ref{carolRef, opsRef, robotRef})
		if err != nil || names[opsRef.Key()].Name != "ops" || names[robotRef.Key()].Name != "robot" || names[carolRef.Key()].Email == nil {
			t.Fatalf("names = %+v, %v", names, err)
		}
	})

	t.Run("org standing sees active members only", func(t *testing.T) {
		stranger := models.Ref{Type: models.TypeUser, ID: "00000000-0000-4000-8000-000000000001"}
		st, err := s.OrgStanding(ctx, org, []models.Ref{carolRef, opsRef, robotRef, stranger})
		if err != nil || !st.ActiveUsers[carol] || !st.UsersWithRow[carol] || !st.ActiveGroups[ops] || !st.ActiveIdentities[robot] || st.UsersWithRow[stranger.ID] {
			t.Fatalf("standing = %+v, %v", st, err)
		}
		users, identities, err := s.LockOrgAccess(ctx, org, []string{carol, stranger.ID}, []string{robot})
		if err != nil || !users[carol] || users[stranger.ID] || !identities[robot] {
			t.Fatalf("locked = %v %v %v", users, identities, err)
		}
	})

	t.Run("creates, re-roles and deletes memberships", func(t *testing.T) {
		created, err := s.CreateMemberships(ctx, org, project, []models.Ref{carolRef, opsRef}, models.RoleMember)
		if err != nil || len(created) != 2 || created[carolRef.Key()].IsZero() {
			t.Fatalf("created = %v, %v", created, err)
		}
		found, err := s.FindMemberships(ctx, project, []models.Ref{adminRef, carolRef, opsRef, robotRef})
		if err != nil || len(found) != 3 || !found[carolRef.Key()].HoldsOnly(models.RoleMember) || !found[adminRef.Key()].HoldsOnly(models.RoleAdmin) {
			t.Fatalf("found = %+v, %v", found, err)
		}
		carolID, adminID := found[carolRef.Key()].ID, found[adminRef.Key()].ID
		if err := s.ReplaceRoles(ctx, []string{carolID}, models.RoleAdmin); err != nil {
			t.Fatal(err)
		}
		if n, err := s.CountLiveAdmins(ctx, project, []string{adminID}, true); err != nil || n != 1 {
			t.Fatalf("admins besides admin = %d, %v", n, err)
		}
		if n, err := s.CountLiveAdmins(ctx, project, []string{adminID, carolID}, false); err != nil || n != 2 {
			t.Fatalf("admins among both = %d, %v", n, err)
		}
		if err := s.LockMemberships(ctx, []string{carolID}); err != nil {
			t.Fatal(err)
		}
		if err := s.DeleteGrants(ctx, project, []models.Ref{carolRef}); err != nil {
			t.Fatal(err)
		}
		if err := s.DeleteMemberships(ctx, []string{carolID}); err != nil {
			t.Fatal(err)
		}
		if err := s.ClearPersonalValues(ctx, project, []models.Ref{carolRef, opsRef}, nil); err != nil {
			t.Fatal(err)
		}
		if err := s.DeleteAccessRequests(ctx, project, []string{carol}); err != nil {
			t.Fatal(err)
		}
		found, err = s.FindMemberships(ctx, project, []models.Ref{carolRef, opsRef})
		if err != nil || len(found) != 1 {
			t.Fatalf("after delete = %+v, %v", found, err)
		}
		if err := s.LockAdmins(ctx, project); err != nil {
			t.Fatal(err)
		}
	})
}
