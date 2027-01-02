package models

import (
	"testing"

	"github.com/google/uuid"
)

func TestMatchCN(t *testing.T) {
	cases := []struct {
		name, requested string
		found           []string
		want            string
	}{
		{"an exact match wins over another case", "Admins", []string{"admins", "Admins"}, "Admins"},
		{"a single match in another case is used as the directory spells it", "admins", []string{"Admins", "Admins", "Devs"}, "Admins"},
		{"nothing matches", "ops", []string{"Admins"}, ""},
	}
	for _, c := range cases {
		if got, err := MatchCN(c.requested, c.found); err != nil || got != c.want {
			t.Errorf("%s: got %q, %v", c.name, got, err)
		}
	}
	_, err := MatchCN("admins", []string{"Admins", "ADMINS"})
	want := "Multiple LDAP groups match CN 'admins' case-insensitively: Admins, ADMINS. Enter the exact CN of the intended group."
	if err == nil || err.Error() != want {
		t.Fatalf("got %v", err)
	}
}

func TestGroupIDsFor(t *testing.T) {
	admins, devs := NewGroupMap(uuid.New(), "Admins", uuid.New()), NewGroupMap(uuid.New(), "Devs", uuid.New())
	got := GroupIDsFor([]*GroupMap{admins, devs}, []string{"ADMINS", "ops"})
	if len(got) != 1 || got[0] != admins.GroupID {
		t.Fatalf("got %v", got)
	}
	if got := GroupIDsFor([]*GroupMap{admins}, nil); got == nil || len(got) != 0 {
		t.Fatalf("got %v", got)
	}
}
