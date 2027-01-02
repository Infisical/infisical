package models

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestMappings(t *testing.T) {
	orgID, roleID, now := uuid.New(), uuid.New(), time.Now()
	build := func(mappings ...Mapping) *Mappings {
		set, err := New(orgID, mappings, now)
		if err != nil {
			t.Fatal(err)
		}
		return set
	}

	t.Run("refuses a group mapped twice", func(t *testing.T) {
		_, err := New(orgID, []Mapping{{GroupName: "eng", Role: "member"}, {GroupName: "eng", Role: "admin"}}, now)
		want := "Group 'eng' is mapped more than once. Map each group to a single organization role."
		if err == nil || err.Error() != want {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("gives a mapped group's role and nothing for an unmapped one", func(t *testing.T) {
		set := build(Mapping{GroupName: "eng", Role: RoleCustom, RoleID: &roleID})
		if got := set.RoleFor("eng"); got == nil || got.Role != RoleCustom || *got.RoleID != roleID {
			t.Fatalf("got %+v", got)
		}
		if got := set.RoleFor("ops"); got != nil {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("accepts the set the caller read in any order, and refuses one changed since", func(t *testing.T) {
		set := build(Mapping{GroupName: "eng", Role: "member"}, Mapping{GroupName: "ops", Role: RoleCustom, RoleID: &roleID})
		if err := set.AssertUnchangedSince([]Mapping{{GroupName: "ops", Role: RoleCustom, RoleID: &roleID}, {GroupName: "eng", Role: "member"}}); err != nil {
			t.Fatal(err)
		}
		for _, changed := range [][]Mapping{
			{{GroupName: "eng", Role: "member"}},
			{{GroupName: "eng", Role: "admin"}, {GroupName: "ops", Role: RoleCustom, RoleID: &roleID}},
			{{GroupName: "eng", Role: "member"}, {GroupName: "ops", Role: RoleCustom}},
		} {
			if err := set.AssertUnchangedSince(changed); err == nil {
				t.Fatalf("accepted %+v", changed)
			}
		}
	})

	t.Run("lists what a replacement grants and what it takes away, not counting No Access", func(t *testing.T) {
		current := build(Mapping{GroupName: "eng", Role: "member"}, Mapping{GroupName: "guests", Role: RoleNoAccess}, Mapping{GroupName: "ops", Role: "admin"})
		next := build(Mapping{GroupName: "eng", Role: "member"}, Mapping{GroupName: "ops", Role: "member"}, Mapping{GroupName: "new", Role: RoleNoAccess})
		granted, replaced := current.ChangesTo(next)
		if len(granted) != 2 || granted[0].GroupName != "ops" || granted[1].GroupName != "new" {
			t.Fatalf("granted %+v", granted)
		}
		if len(replaced) != 1 || replaced[0].GroupName != "ops" || replaced[0].Role != "admin" {
			t.Fatalf("replaced %+v", replaced)
		}
	})
}
