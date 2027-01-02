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
}
