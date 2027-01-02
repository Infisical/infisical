package accesscontroltest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type MembershipFixtures interface {
	NewOrg() uuid.UUID
	NewProject(orgID uuid.UUID) string
	NewUser() uuid.UUID
	NewIdentity(orgID uuid.UUID, name string) uuid.UUID
	NewGroup(orgID uuid.UUID) uuid.UUID
}

// RunMembershipsContract is what every store.Memberships must do.
func RunMembershipsContract(t *testing.T, s store.Memberships, fx MembershipFixtures) {
	t.Helper()
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Millisecond)
	user := func() models.Actor { return models.Actor{Kind: models.ActorUser, ID: fx.NewUser()} }
	add := func(t *testing.T, scope models.Scope, actor models.Actor, roles ...models.RoleInput) *models.Membership {
		t.Helper()
		membership, err := models.NewMembership(models.NewMembershipInput{Scope: scope, Actor: actor, Roles: roles}, now)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.Insert(ctx, membership); err != nil {
			t.Fatal(err)
		}
		return membership
	}
	admin, member := models.RoleInput{Role: "admin"}, models.RoleInput{Role: "member"}
	start := now.Add(-time.Minute)
	temporaryAdmin := models.RoleInput{Role: "admin", IsTemporary: true, TemporaryRange: "1h", TemporaryAccessStartTime: &start}
	ids := func(memberships []*models.Membership) map[uuid.UUID]bool {
		out := map[uuid.UUID]bool{}
		for _, membership := range memberships {
			out[membership.ID()] = true
		}
		return out
	}

	t.Run("inserts a membership with its roles and finds it by id, actor and scope", func(t *testing.T) {
		org := fx.NewOrg()
		project := fx.NewProject(org)
		alice, bot, group := user(), models.Actor{Kind: models.ActorIdentity, ID: fx.NewIdentity(org, "bot")}, models.Actor{Kind: models.ActorGroup, ID: fx.NewGroup(org)}
		orgRow := add(t, models.OrgScope(org), alice, member)
		projectRow := add(t, models.ProjectScope(org, project), alice, admin, member)
		botRow := add(t, models.ProjectScope(org, project), bot, member)
		groupRow := add(t, models.ProjectScope(org, project), group, member)
		resourceRow := add(t, models.ResourceScope(org, project, "pam-account", "r1"), alice, admin)

		found, err := s.FindByID(ctx, projectRow.ID(), pgtx.Primary)
		if err != nil || found == nil {
			t.Fatalf("got %v, %v", found, err)
		}
		if found.Actor() != alice || !found.IsInScope(models.ProjectScope(org, project)) || !found.IsActive() {
			t.Fatalf("restored %+v", found.Record())
		}
		if roles := found.Roles(); len(roles) != 2 || roles[0].Record().Role != "admin" || roles[1].Record().Role != "member" {
			t.Fatalf("roles %+v", found.Record().Roles)
		}
		missing, err := s.FindByID(ctx, uuid.New(), pgtx.Primary)
		if err != nil || missing != nil {
			t.Fatalf("got %v, %v", missing, err)
		}

		byActors, err := s.FindByActors(ctx, models.ProjectScope(org, project), []models.Actor{alice, group, user()}, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		if got := ids(byActors); len(got) != 2 || !got[projectRow.ID()] || !got[groupRow.ID()] {
			t.Fatalf("by actors: %v", got)
		}
		direct, err := s.FindDirectInProject(ctx, org, project, alice, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		if got := ids(direct); len(got) != 2 || !got[projectRow.ID()] || !got[resourceRow.ID()] {
			t.Fatalf("direct in project: %v", got)
		}
		identities, err := s.ListByScope(ctx, models.ProjectScope(org, project), models.ActorIdentity, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		if got := ids(identities); len(got) != 1 || !got[botRow.ID()] {
			t.Fatalf("identities: %v", got)
		}
		all, err := s.ListByScope(ctx, models.ProjectScope(org, project), "", pgtx.Primary)
		if err != nil || len(all) != 3 {
			t.Fatalf("got %d, %v", len(all), err)
		}
		inScope, err := s.FindByIDs(ctx, models.OrgScope(org), []uuid.UUID{orgRow.ID(), projectRow.ID()}, "", pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		if got := ids(inScope); len(got) != 1 || !got[orgRow.ID()] {
			t.Fatalf("by ids in org scope: %v", got)
		}
	})

	t.Run("save writes the state and replaces roles only when they changed", func(t *testing.T) {
		org := fx.NewOrg()
		membership := add(t, models.OrgScope(org), user(), member)
		stored, err := s.FindByID(ctx, membership.ID(), pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		roleID := stored.Roles()[0].Record().ID
		stored.Deactivate()
		saved, err := s.Save(ctx, stored)
		if err != nil {
			t.Fatal(err)
		}
		if saved.IsActive() || len(saved.Roles()) != 1 || saved.Roles()[0].Record().ID != roleID {
			t.Fatalf("saved %+v", saved.Record())
		}
		if err := saved.ChangeRoles([]models.RoleInput{admin}, nil, now); err != nil {
			t.Fatal(err)
		}
		saved, err = s.Save(ctx, saved)
		if err != nil {
			t.Fatal(err)
		}
		if roles := saved.Roles(); len(roles) != 1 || roles[0].Record().Role != "admin" {
			t.Fatalf("roles %+v", saved.Record().Roles)
		}
	})

	t.Run("deletes and locks by id", func(t *testing.T) {
		org := fx.NewOrg()
		kept, dropped := add(t, models.OrgScope(org), user(), member), add(t, models.OrgScope(org), user(), member)
		if err := s.DeleteByIDs(ctx, []uuid.UUID{dropped.ID()}); err != nil {
			t.Fatal(err)
		}
		locked, err := s.LockByIDs(ctx, []uuid.UUID{kept.ID(), dropped.ID()})
		if err != nil {
			t.Fatal(err)
		}
		if len(locked) != 1 || locked[0] != kept.ID() {
			t.Fatalf("locked %v", locked)
		}
		if err := s.DeleteByIDs(ctx, nil); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("counts the active holders of a role by the owner's rule", func(t *testing.T) {
		org := fx.NewOrg()
		scope := models.OrgScope(org)
		permanent := add(t, scope, user(), admin)
		add(t, scope, user(), member, temporaryAdmin)
		add(t, scope, models.Actor{Kind: models.ActorIdentity, ID: fx.NewIdentity(org, "bot")}, admin)
		add(t, scope, user(), member)
		inactive := add(t, scope, user(), admin)
		stored, err := s.FindByID(ctx, inactive.ID(), pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		stored.Deactivate()
		if _, err := s.Save(ctx, stored); err != nil {
			t.Fatal(err)
		}
		add(t, models.OrgScope(fx.NewOrg()), user(), admin)

		cases := []struct {
			name  string
			count store.RoleHolderCount
			want  int
		}{
			{"permanent holders of any kind", store.RoleHolderCount{Scope: scope, Role: "admin"}, 2},
			{"users only", store.RoleHolderCount{Scope: scope, Role: "admin", Holders: store.RoleHolderRule{UsersOnly: true}}, 1},
			{"unexpired temporary counts", store.RoleHolderCount{Scope: scope, Role: "admin", Holders: store.RoleHolderRule{CountsUnexpiredTemporary: true}}, 3},
			{"excluding one", store.RoleHolderCount{Scope: scope, Role: "admin", ExcludeMembershipIDs: []uuid.UUID{permanent.ID()}}, 1},
			{"only among some", store.RoleHolderCount{Scope: scope, Role: "admin", OnlyMembershipIDs: []uuid.UUID{permanent.ID()}}, 1},
			{"only among none", store.RoleHolderCount{Scope: scope, Role: "admin", OnlyMembershipIDs: []uuid.UUID{}}, 0},
		}
		for _, c := range cases {
			got, err := s.CountLiveRoleHolders(ctx, c.count, now, pgtx.Primary)
			if err != nil {
				t.Fatal(err)
			}
			if got != c.want {
				t.Errorf("%s: got %d, want %d", c.name, got, c.want)
			}
		}
		afterExpiry, err := s.CountLiveRoleHolders(ctx, store.RoleHolderCount{Scope: scope, Role: "admin", Holders: store.RoleHolderRule{CountsUnexpiredTemporary: true}}, now.Add(2*time.Hour), pgtx.Primary)
		if err != nil || afterExpiry != 2 {
			t.Fatalf("after expiry: got %d, %v", afterExpiry, err)
		}
	})
}
