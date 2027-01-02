package models

import (
	"regexp"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestNewGroup_KeepsTheSlugItIsGiven(t *testing.T) {
	group := NewGroup(uuid.New(), "Platform Team", "platform", time.Now())
	if group.Slug() != "platform" || group.Name() != "Platform Team" {
		t.Errorf("got %+v", group.Record())
	}
}

func TestNewGroup_DerivesASlugFromTheNameWithASuffix(t *testing.T) {
	first := NewGroup(uuid.New(), "Platform Team", "", time.Now())
	second := NewGroup(uuid.New(), "Platform Team", "", time.Now())
	pattern := regexp.MustCompile(`^platform-team-[a-z0-9-]+$`)
	if !pattern.MatchString(first.Slug()) || !pattern.MatchString(second.Slug()) {
		t.Errorf("got %q and %q", first.Slug(), second.Slug())
	}
	if first.ID() == second.ID() {
		t.Error("expected distinct ids")
	}
}

func TestGroupIsOwnedBy_TheOrgThatCreatedItOnly(t *testing.T) {
	org := uuid.New()
	group := NewGroup(org, "g", "g", time.Now())
	if !group.IsOwnedBy(org) || group.IsOwnedBy(uuid.New()) {
		t.Error("expected only the creating org to own the group")
	}
}

func TestGroupRename_ChangesOnlyWhatIsGivenAndSlugifiesANewSlug(t *testing.T) {
	group := NewGroup(uuid.New(), "Platform", "platform", time.Now())
	group.Rename(nil, "")
	if group.Name() != "Platform" || group.Slug() != "platform" {
		t.Errorf("got %+v", group.Record())
	}
	name := "Infra"
	group.Rename(&name, "")
	if group.Name() != "Infra" || group.Slug() != "platform" {
		t.Errorf("got %+v", group.Record())
	}
	group.Rename(nil, "Infra Team")
	if group.Name() != "Infra" || group.Slug() != "infra-team" {
		t.Errorf("got %+v", group.Record())
	}
}

func TestGroupRefIn_NamesTheGroupItsOrgAndTheRoot(t *testing.T) {
	org, root := uuid.New(), uuid.New()
	group := NewGroup(org, "g", "g", time.Now())
	if ref := group.RefIn(root); ref != (GroupRef{ID: group.ID(), OrgID: org, RootOrgID: root}) {
		t.Errorf("got %+v", ref)
	}
}

func TestSlugify(t *testing.T) {
	for text, want := range map[string]string{
		"Foo Bar":             "foo-bar",
		"fooBar":              "foo-bar",
		"  --Hello__World!! ": "hello-world",
		"APIKey v2":           "api-key-v2",
		"R&D":                 "r-and-d",
	} {
		if got := Slugify(text); got != want {
			t.Errorf("Slugify(%q) = %q, want %q", text, got, want)
		}
	}
}
