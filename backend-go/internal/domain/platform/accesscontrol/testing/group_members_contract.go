package accesscontroltest

import (
	"sort"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type GroupMemberFixtures interface {
	NewOrg() uuid.UUID
	NewUser() uuid.UUID
	NewIdentity(orgID uuid.UUID, name string) uuid.UUID
	NewGroup(orgID uuid.UUID) uuid.UUID
	LinkGroupToOrg(groupID, orgID uuid.UUID)
}

func sortedIDs(ids []uuid.UUID) []string {
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = id.String()
	}
	sort.Strings(out)
	return out
}

func sameIDs(t *testing.T, got, want []uuid.UUID) {
	t.Helper()
	g, w := sortedIDs(got), sortedIDs(want)
	if len(g) != len(w) {
		t.Fatalf("got %v, want %v", g, w)
	}
	for i := range g {
		if g[i] != w[i] {
			t.Fatalf("got %v, want %v", g, w)
		}
	}
}

// RunGroupMembersContract is what every store.GroupMembers must do.
func RunGroupMembersContract(t *testing.T, s store.GroupMembers, fx GroupMemberFixtures) {
	t.Helper()
	ctx := t.Context()
	user := func(id uuid.UUID) models.Actor { return models.Actor{Kind: models.ActorUser, ID: id} }
	identity := func(id uuid.UUID) models.Actor { return models.Actor{Kind: models.ActorIdentity, ID: id} }
	add := func(t *testing.T, groupID uuid.UUID, actor models.Actor, pending bool) models.GroupMember {
		t.Helper()
		member, err := models.NewGroupMember(groupID, actor, pending)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.Insert(ctx, []models.GroupMember{member}); err != nil {
			t.Fatal(err)
		}
		return member
	}

	t.Run("finds the asked members of both kinds, pending included", func(t *testing.T) {
		org := fx.NewOrg()
		group, other := fx.NewGroup(org), fx.NewGroup(org)
		alice, bob, bot := fx.NewUser(), fx.NewUser(), fx.NewIdentity(org, "bot")
		pending := add(t, group, user(alice), true)
		add(t, group, identity(bot), false)
		add(t, other, user(bob), false)

		found, err := s.FindMembers(ctx, group, []models.Actor{user(alice), user(alice), user(bob), identity(bot)}, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		if len(found) != 2 {
			t.Fatalf("got %d members, want 2: %+v", len(found), found)
		}
		for _, member := range found {
			if member.GroupID != group {
				t.Fatalf("member of another group: %+v", member)
			}
			if member.Actor == user(alice) && (member.ID != pending.ID || !member.IsPending) {
				t.Fatalf("pending user restored as %+v", member)
			}
			if member.Actor == identity(bot) && member.IsPending {
				t.Fatal("an identity is never pending")
			}
		}
		none, err := s.FindMembers(ctx, group, nil, pgtx.Primary)
		if err != nil || len(none) != 0 {
			t.Fatalf("no actors: got %v, %v", none, err)
		}
	})

	t.Run("lists user ids per group and leaves out identities and empty groups", func(t *testing.T) {
		org := fx.NewOrg()
		group, other, empty := fx.NewGroup(org), fx.NewGroup(org), fx.NewGroup(org)
		alice, bob := fx.NewUser(), fx.NewUser()
		add(t, group, user(alice), false)
		add(t, group, user(bob), true)
		add(t, group, identity(fx.NewIdentity(org, "bot")), false)
		add(t, other, user(alice), false)

		ids, err := s.ListUserIDs(ctx, group, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		sameIDs(t, ids, []uuid.UUID{alice, bob})

		byGroup, err := s.ListUserIDsByGroupIDs(ctx, []uuid.UUID{group, other, empty, group}, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		if len(byGroup) != 2 {
			t.Fatalf("got %d groups, want 2", len(byGroup))
		}
		sameIDs(t, byGroup[group], []uuid.UUID{alice, bob})
		sameIDs(t, byGroup[other], []uuid.UUID{alice})

		of, err := s.FindGroupIDsOfUser(ctx, bob, []uuid.UUID{group, other, empty}, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		if len(of) != 1 || !of[group] {
			t.Fatalf("got %v", of)
		}
		noGroups, err := s.FindGroupIDsOfUser(ctx, bob, nil, pgtx.Primary)
		if err != nil || len(noGroups) != 0 {
			t.Fatalf("got %v, %v", noGroups, err)
		}
	})

	t.Run("a group's orgs are its owner and every org it is linked into", func(t *testing.T) {
		org, sub := fx.NewOrg(), fx.NewOrg()
		group := fx.NewGroup(org)
		fx.LinkGroupToOrg(group, org)
		fx.LinkGroupToOrg(group, sub)
		ids, err := s.FindGroupOrgIDs(ctx, group, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		sameIDs(t, ids, []uuid.UUID{org, sub})
	})

	t.Run("removes only the asked actors and returns what it deleted", func(t *testing.T) {
		org := fx.NewOrg()
		group := fx.NewGroup(org)
		alice, bob, bot := fx.NewUser(), fx.NewUser(), fx.NewIdentity(org, "bot")
		add(t, group, user(alice), true)
		add(t, group, user(bob), false)
		add(t, group, identity(bot), false)

		removed, err := s.RemoveMembers(ctx, group, []models.Actor{user(alice), identity(bot), user(fx.NewUser())})
		if err != nil {
			t.Fatal(err)
		}
		if len(removed) != 2 {
			t.Fatalf("removed %d, want 2: %+v", len(removed), removed)
		}
		for _, member := range removed {
			if member.Actor == user(alice) && !member.IsPending {
				t.Fatal("the removed pending member lost its flag")
			}
		}
		left, err := s.ListUserIDs(ctx, group, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		sameIDs(t, left, []uuid.UUID{bob})
		again, err := s.RemoveMembers(ctx, group, []models.Actor{user(alice)})
		if err != nil || len(again) != 0 {
			t.Fatalf("second removal: %v, %v", again, err)
		}
	})

	t.Run("removes actors from the groups the orgs own, not from other orgs' groups", func(t *testing.T) {
		org, otherOrg := fx.NewOrg(), fx.NewOrg()
		owned, foreign := fx.NewGroup(org), fx.NewGroup(otherOrg)
		alice, bob, bot := fx.NewUser(), fx.NewUser(), fx.NewIdentity(org, "bot")
		for _, group := range []uuid.UUID{owned, foreign} {
			add(t, group, user(alice), false)
			add(t, group, user(bob), false)
			add(t, group, identity(bot), false)
		}

		if err := s.RemoveFromGroupsOwnedByOrgs(ctx, store.OrgActors{UserIDs: []uuid.UUID{alice}}); err != nil {
			t.Fatal(err)
		}
		if err := s.RemoveFromGroupsOwnedByOrgs(ctx, store.OrgActors{OrgIDs: []uuid.UUID{org}, UserIDs: []uuid.UUID{alice}, IdentityIDs: []uuid.UUID{bot}}); err != nil {
			t.Fatal(err)
		}
		all := []models.Actor{user(alice), user(bob), identity(bot)}
		inOwned, err := s.FindMembers(ctx, owned, all, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		if len(inOwned) != 1 || inOwned[0].Actor != user(bob) {
			t.Fatalf("owned group kept %+v", inOwned)
		}
		inForeign, err := s.FindMembers(ctx, foreign, all, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		if len(inForeign) != 3 {
			t.Fatalf("foreign group kept %d, want 3", len(inForeign))
		}
	})
}
