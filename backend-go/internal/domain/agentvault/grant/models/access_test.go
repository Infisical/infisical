package models_test

import (
	"slices"
	"testing"

	"github.com/infisical/api/internal/domain/agentvault/grant/models"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
)

var (
	ana     = member.Ref{Type: member.TypeUser, ID: "ana"}
	devs    = member.Ref{Type: member.TypeGroup, ID: "devs"}
	ops     = member.Ref{Type: member.TypeGroup, ID: "ops"}
	eng     = models.NamedRef{ID: "eng", Name: "engineering"}
	support = models.NamedRef{ID: "support", Name: "support"}
)

func facts() *models.AccessFacts {
	return &models.AccessFacts{
		Bundles:       []models.NamedRef{eng, support},
		BundleHolders: map[string][]string{"eng": {devs.Key()}, "support": {"user:someone-else"}},
		MemberGroups:  map[string][]string{ana.Key(): {"ops", "devs"}},
		LiveGroupIDs:  []string{"devs", "ops"},
		GroupNames:    map[string]string{"devs": "Devs", "ops": "ops"},
	}
}

func TestBundlesReachedThroughTheMemberOrTheirGroups(t *testing.T) {
	got := facts().For(ana)
	if !slices.Equal(got.AccessBundles, []models.NamedRef{eng}) || got.IsAdmin {
		t.Fatalf("ana = %+v", got)
	}
}

func TestGroupsHoldingTheItemAreListedByName(t *testing.T) {
	f := facts()
	f.ItemGroupIDs = []string{"ops", "devs"}
	got := f.For(ana)
	if len(got.Groups) != 2 || got.Groups[0].Name != "Devs" || got.Groups[1].Name != "ops" {
		t.Fatalf("groups = %+v", got.Groups)
	}
}

func TestAGroupCountsOnlyItsOwnBundleGrants(t *testing.T) {
	f := facts()
	f.ItemGroupIDs = []string{"ops"}
	got := f.For(ops)
	if len(got.AccessBundles) != 0 || len(got.Groups) != 0 {
		t.Fatalf("ops = %+v", got)
	}
}

func TestAGroupWithoutALiveRoleConfersNothing(t *testing.T) {
	f := facts()
	f.LiveGroupIDs = []string{"ops"}
	f.AdminKeys = []string{devs.Key()}
	if got := f.For(ana); got.IsAdmin || len(got.AccessBundles) != 0 {
		t.Fatalf("ana = %+v", got)
	}
}

func TestAdminThroughAGroup(t *testing.T) {
	f := facts()
	f.AdminKeys = []string{devs.Key()}
	if !f.For(ana).IsAdmin || f.For(ops).IsAdmin {
		t.Fatal("admin reach is wrong")
	}
}

func TestRequestedLowercasesAndNamesEachActorOnce(t *testing.T) {
	got := models.Requested([]string{"ABC", "abc"}, []string{"G"}, []string{"i"})
	want := []member.Ref{{Type: member.TypeUser, ID: "abc"}, {Type: member.TypeGroup, ID: "g"}, {Type: member.TypeMachineIdentity, ID: "i"}}
	if !slices.Equal(got, want) {
		t.Fatalf("requested = %+v", got)
	}
}
