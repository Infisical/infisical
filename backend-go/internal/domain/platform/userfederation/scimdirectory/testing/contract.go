package scimdirectorytest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/store"
)

// Fixtures is the directory both stores are seeded with before the contract runs: Org has exactly
// two members, Aliased (with a SAML alias whose external id is AliasedExternalID) and Plain, and
// owns exactly two groups, Engineers (holding both members) and Empty. OtherOrg has neither.
type Fixtures struct {
	Org, OtherOrg     uuid.UUID
	Aliased, Plain    uuid.UUID
	AliasedExternalID string
	Engineers, Empty  uuid.UUID
}

// RunStoreContract is the behavior the Postgres store and the fake share. SCIM filters are
// covered by the Postgres store's own test: the fake does not evaluate them.
func RunStoreContract(t *testing.T, s store.Store, f Fixtures) {
	ctx := t.Context()
	all := store.MemberQuery{OrgID: f.Org, AliasType: models.AliasSAML}

	members, err := s.ListMembers(ctx, all, store.Page{})
	if err != nil || len(members) != 2 {
		t.Fatalf("ListMembers = %d members, %v", len(members), err)
	}
	if members[0].MembershipID.String() > members[1].MembershipID.String() {
		t.Fatal("members are ordered by membership id")
	}
	firstPage, err := s.ListMembers(ctx, all, store.Page{Limit: 1})
	if err != nil || len(firstPage) != 1 || firstPage[0].MembershipID != members[0].MembershipID {
		t.Fatalf("first page = %+v, %v", firstPage, err)
	}
	secondPage, err := s.ListMembers(ctx, all, store.Page{Offset: 1, Limit: 1})
	if err != nil || len(secondPage) != 1 || secondPage[0].MembershipID != members[1].MembershipID {
		t.Fatalf("second page = %+v, %v", secondPage, err)
	}
	if count, err := s.CountMembers(ctx, all); err != nil || count != 2 {
		t.Fatalf("CountMembers = %d, %v", count, err)
	}
	if count, err := s.CountMembers(ctx, store.MemberQuery{OrgID: f.OtherOrg, AliasType: models.AliasSAML}); err != nil || count != 0 {
		t.Fatalf("another org's CountMembers = %d, %v", count, err)
	}

	aliased, err := s.FindMember(ctx, f.Org, models.AliasSAML, f.Aliased)
	if err != nil || aliased == nil || aliased.SCIMUserName() != f.AliasedExternalID {
		t.Fatalf("FindMember(aliased) = %+v, %v", aliased, err)
	}
	plain, err := s.FindMember(ctx, f.Org, models.AliasSAML, f.Plain)
	if err != nil || plain == nil || plain.ExternalID != nil || plain.SCIMUserName() != plain.Username {
		t.Fatalf("FindMember(plain) = %+v, %v", plain, err)
	}
	for name, lookup := range map[string][2]uuid.UUID{"another org": {f.OtherOrg, f.Aliased}, "unknown": {f.Org, uuid.New()}} {
		if found, err := s.FindMember(ctx, lookup[0], models.AliasSAML, lookup[1]); err != nil || found != nil {
			t.Fatalf("FindMember(%s) = %+v, %v", name, found, err)
		}
	}

	groups, err := s.ListGroups(ctx, store.GroupQuery{OrgID: f.Org}, store.Page{})
	if err != nil || len(groups) != 2 {
		t.Fatalf("ListGroups = %d groups, %v", len(groups), err)
	}
	name := "Engineers"
	byName, err := s.ListGroups(ctx, store.GroupQuery{OrgID: f.Org, Name: &name}, store.Page{})
	if err != nil || len(byName) != 1 || byName[0].ID != f.Engineers {
		t.Fatalf("ListGroups(by name) = %+v, %v", byName, err)
	}
	if count, err := s.CountGroups(ctx, store.GroupQuery{OrgID: f.Org, ID: &f.Empty}); err != nil || count != 1 {
		t.Fatalf("CountGroups(by id) = %d, %v", count, err)
	}
	if count, err := s.CountGroups(ctx, store.GroupQuery{OrgID: f.OtherOrg}); err != nil || count != 0 {
		t.Fatalf("another org's CountGroups = %d, %v", count, err)
	}
	if group, err := s.FindGroup(ctx, f.Org, f.Engineers); err != nil || group == nil || group.Name != "Engineers" {
		t.Fatalf("FindGroup = %+v, %v", group, err)
	}
	if group, err := s.FindGroup(ctx, f.OtherOrg, f.Engineers); err != nil || group != nil {
		t.Fatalf("FindGroup from another org = %+v, %v", group, err)
	}

	for name, list := range map[string]func() ([]models.GroupMember, error){
		"ListGroupMembersInOrg":   func() ([]models.GroupMember, error) { return s.ListGroupMembersInOrg(ctx, f.Org, f.Engineers) },
		"ListGroupOrgMemberships": func() ([]models.GroupMember, error) { return s.ListGroupOrgMemberships(ctx, f.Org, f.Engineers) },
	} {
		groupMembers, err := list()
		if err != nil || len(groupMembers) != 2 {
			t.Fatalf("%s = %+v, %v", name, groupMembers, err)
		}
		seen := map[uuid.UUID]bool{groupMembers[0].MembershipID: true, groupMembers[1].MembershipID: true}
		if !seen[f.Aliased] || !seen[f.Plain] {
			t.Fatalf("%s names memberships %+v", name, groupMembers)
		}
	}
	if none, err := s.ListGroupMembersInOrg(ctx, f.Org, f.Empty); err != nil || len(none) != 0 {
		t.Fatalf("empty group members = %+v, %v", none, err)
	}
}
