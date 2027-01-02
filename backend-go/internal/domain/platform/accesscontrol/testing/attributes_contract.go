package accesscontroltest

import (
	"sort"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type AttributeFixtures interface {
	NewOrg() uuid.UUID
	NewUser() uuid.UUID
	NewIdentity(orgID uuid.UUID, name string) uuid.UUID
}

// RunIdentityAttributesContract is what every store.IdentityAttributes must do.
func RunIdentityAttributesContract(t *testing.T, s store.IdentityAttributes, fx AttributeFixtures) {
	t.Helper()
	ctx := t.Context()
	pairs := func(attributes []store.ActorAttribute) []string {
		out := make([]string, len(attributes))
		for i, attribute := range attributes {
			out[i] = attribute.ActorID.String() + ":" + attribute.Key + "=" + attribute.Value
		}
		sort.Strings(out)
		return out
	}
	wantPairs := func(t *testing.T, got []store.ActorAttribute, want ...string) {
		t.Helper()
		g := pairs(got)
		sort.Strings(want)
		if len(g) != len(want) {
			t.Fatalf("got %v, want %v", g, want)
		}
		for i := range g {
			if g[i] != want[i] {
				t.Fatalf("got %v, want %v", g, want)
			}
		}
	}

	t.Run("replace swaps the actor's attributes in that org only", func(t *testing.T) {
		org, otherOrg := fx.NewOrg(), fx.NewOrg()
		userID := fx.NewUser()
		user := models.Actor{Kind: models.ActorUser, ID: userID}
		if _, err := s.Replace(ctx, otherOrg, user, []store.NewActorAttribute{{Key: "team", Value: "other"}}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Replace(ctx, org, user, []store.NewActorAttribute{{Key: "team", Value: "old"}}); err != nil {
			t.Fatal(err)
		}
		inserted, err := s.Replace(ctx, org, user, []store.NewActorAttribute{{Key: "team", Value: "infra"}, {Key: "region", Value: "eu"}})
		if err != nil {
			t.Fatal(err)
		}
		wantPairs(t, inserted, userID.String()+":team=infra", userID.String()+":region=eu")
		for _, attribute := range inserted {
			if attribute.ID == uuid.Nil {
				t.Fatal("inserted attribute has no id")
			}
		}

		inOrg, err := s.ListForActors(ctx, models.ActorUser, []uuid.UUID{userID}, &org, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		wantPairs(t, inOrg, userID.String()+":team=infra", userID.String()+":region=eu")
		everywhere, err := s.ListForActors(ctx, models.ActorUser, []uuid.UUID{userID}, nil, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		wantPairs(t, everywhere, userID.String()+":team=infra", userID.String()+":region=eu", userID.String()+":team=other")

		cleared, err := s.Replace(ctx, org, user, nil)
		if err != nil || len(cleared) != 0 {
			t.Fatalf("got %v, %v", cleared, err)
		}
		left, err := s.ListForActors(ctx, models.ActorUser, []uuid.UUID{userID}, nil, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		wantPairs(t, left, userID.String()+":team=other")
	})

	t.Run("users and identities are listed by kind, and delete removes one actor's", func(t *testing.T) {
		org := fx.NewOrg()
		userID, botID, otherBotID := fx.NewUser(), fx.NewIdentity(org, "bot"), fx.NewIdentity(org, "other")
		bot := models.Actor{Kind: models.ActorIdentity, ID: botID}
		for actor, value := range map[models.Actor]string{
			{Kind: models.ActorUser, ID: userID}: "u",
			bot:                                  "b",
			{Kind: models.ActorIdentity, ID: otherBotID}: "o",
		} {
			if _, err := s.Replace(ctx, org, actor, []store.NewActorAttribute{{Key: "k", Value: value}}); err != nil {
				t.Fatal(err)
			}
		}
		identities, err := s.ListForActors(ctx, models.ActorIdentity, []uuid.UUID{botID, otherBotID, userID}, &org, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		wantPairs(t, identities, botID.String()+":k=b", otherBotID.String()+":k=o")

		if err := s.DeleteForActor(ctx, org, bot); err != nil {
			t.Fatal(err)
		}
		identities, err = s.ListForActors(ctx, models.ActorIdentity, []uuid.UUID{botID, otherBotID}, &org, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		wantPairs(t, identities, otherBotID.String()+":k=o")
		none, err := s.ListForActors(ctx, models.ActorUser, nil, &org, pgtx.Primary)
		if err != nil || len(none) != 0 {
			t.Fatalf("got %v, %v", none, err)
		}
	})

	t.Run("a group has no attributes", func(t *testing.T) {
		group := models.Actor{Kind: models.ActorGroup, ID: uuid.New()}
		if _, err := s.Replace(ctx, fx.NewOrg(), group, nil); err == nil {
			t.Fatal("replace for a group must be refused")
		}
	})
}
