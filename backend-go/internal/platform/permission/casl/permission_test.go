package casl

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"github.com/infisical/api/internal/platform/errutil"
)

func rule(action, subject string) Rule {
	return Rule{Action: StringList{action}, Subject: StringList{subject}}
}

func readProdSecrets() *Ability {
	return MustAbility([]Rule{allow("read", "secrets", object{"environment": "prod"})})
}

func TestAssert_DenialNamesTheCheckAndMatchedRules(t *testing.T) {
	permission := readProdSecrets()

	err := permission.Assert("edit", "secrets", object{"environment": "prod"})
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("expected an errutil.Error, got %v", err)
	}
	if apiErr.Status != 403 || apiErr.Name != "PermissionDenied" || apiErr.Message != "You are not allowed to edit on secrets" {
		t.Fatalf("got %+v", apiErr)
	}
	var denial *Denial
	if !errors.As(err, &denial) {
		t.Fatal("expected a Denial cause")
	}
	if denial.Action != "edit" || denial.Subject != "secrets" || denial.Fields["environment"] != "prod" || len(denial.MatchedRules) != 0 {
		t.Fatalf("got %+v", denial)
	}
	if details, _ := json.Marshal(apiErr.Details); string(details) != "[]" {
		t.Fatalf("details = %s", details)
	}

	err = permission.Assert("read", "secrets", object{"environment": "dev"})
	errors.As(err, &apiErr)
	details, _ := json.Marshal(apiErr.Details)
	if string(details) != `[{"action":"read","inverted":false,"subject":"secrets","conditions":{"environment":"prod"}}]` {
		t.Fatalf("details = %s", details)
	}
}

func TestAssert_PassesWhenAllowed(t *testing.T) {
	if err := readProdSecrets().Assert("read", "secrets", object{"environment": "prod"}); err != nil {
		t.Fatal(err)
	}
	if MustAbility(nil).Can("read", "folders", nil) {
		t.Fatal("expected no rules to allow nothing")
	}
}

var (
	memberRules = []Rule{rule("read", "secrets"), rule("read", "identity"), rule("delete", "identity"), rule("delete", "member")}
	adminRules  = append(append([]Rule{}, memberRules...),
		rule("edit", "secrets"), rule("edit", "identity"), rule("assign-role", "identity"), rule("assign-role", "member"))

	adminTarget  = MustAbility(adminRules)
	memberTarget = MustAbility(memberRules)

	legacyAdmin   = NewActorPermission(MustAbility(adminRules), false)
	legacyMember  = NewActorPermission(MustAbility(memberRules), false)
	currentAdmin  = NewActorPermission(MustAbility(adminRules), true)
	currentMember = NewActorPermission(MustAbility(memberRules), true)
	currentNobody = NewActorPermission(MustAbility(nil), true)

	removeIdentity = BoundsCheck{Actions: []string{"delete"}, Subject: "identity", Message: "Failed to remove a more privileged identity"}
)

func TestBoundsViolations_OldPrivilegeSystem(t *testing.T) {
	if missing := legacyAdmin.BoundsViolations(removeIdentity, []RolePermission{{Permission: memberTarget}}); len(missing) != 0 {
		t.Errorf("admin over member: %+v", missing)
	}
	if missing := legacyMember.BoundsViolations(removeIdentity, []RolePermission{{Permission: adminTarget}}); len(missing) == 0 {
		t.Error("expected a member to lack what an admin holds")
	}
	if missing := legacyMember.BoundsViolations(removeIdentity, []RolePermission{{Permission: memberTarget}}); len(missing) != 0 {
		t.Errorf("member over member: %+v", missing)
	}
	if missing := legacyMember.BoundsViolations(removeIdentity, []RolePermission{{Permission: memberTarget}, {Permission: adminTarget}}); len(missing) == 0 {
		t.Error("expected every role of the target to be measured")
	}
	if missing := legacyMember.BoundsViolations(removeIdentity, nil); len(missing) != 0 {
		t.Errorf("no targets: %+v", missing)
	}
}

func TestBoundsViolations_NewPrivilegeSystem(t *testing.T) {
	lacksDelete := []MissingPermission{{Action: "delete", Subject: "identity"}}
	for _, targets := range [][]RolePermission{{{Permission: adminTarget}}, nil} {
		if missing := currentMember.BoundsViolations(removeIdentity, targets); len(missing) != 0 {
			t.Errorf("member: %+v", missing)
		}
		if missing := currentNobody.BoundsViolations(removeIdentity, targets); !reflect.DeepEqual(missing, lacksDelete) {
			t.Errorf("nobody: %+v", missing)
		}
	}

	anyOf := BoundsCheck{Actions: []string{"assign-role", "edit"}, Subject: "member"}
	targets := []RolePermission{{Permission: memberTarget}}
	if missing := currentAdmin.BoundsViolations(anyOf, targets); len(missing) != 0 {
		t.Errorf("admin: %+v", missing)
	}
	if missing := currentMember.BoundsViolations(anyOf, targets); !reflect.DeepEqual(missing, []MissingPermission{{Action: "assign-role", Subject: "member"}}) {
		t.Errorf("member: %+v", missing)
	}
}

func TestBoundsViolations_AssignableRoleCondition(t *testing.T) {
	scopedActor := func(condition any) *ActorPermission {
		return NewActorPermission(MustAbility([]Rule{allow("assign-role", "identity", object{"assignableRole": condition})}), true)
	}
	assignRole := BoundsCheck{Actions: []string{"assign-role"}, Subject: "identity", Fields: object{"identityId": "identity-1"}}

	inList := scopedActor(object{"$in": []any{"viewer", "member"}})
	if missing := inList.BoundsViolations(assignRole, []RolePermission{{Permission: memberTarget, RoleSlug: "member"}}); len(missing) != 0 {
		t.Errorf("covered role: %+v", missing)
	}
	if missing := inList.BoundsViolations(assignRole, []RolePermission{{Permission: adminTarget, RoleSlug: "admin"}}); len(missing) != 1 {
		t.Errorf("excluded role: %+v", missing)
	}
	if _, added := assignRole.Fields["assignableRole"]; added {
		t.Error("expected the caller's fields to be left untouched")
	}

	byGlob := scopedActor(object{"$glob": "team-*"})
	if missing := byGlob.BoundsViolations(assignRole, []RolePermission{{Permission: memberTarget, RoleSlug: "team-a"}}); len(missing) != 0 {
		t.Errorf("glob match: %+v", missing)
	}
	if missing := byGlob.BoundsViolations(assignRole, []RolePermission{{Permission: memberTarget, RoleSlug: "admin"}}); len(missing) == 0 {
		t.Error("expected a role outside the glob to be refused")
	}
}

func TestBoundsViolations_RuleScopedToTheTargetItself(t *testing.T) {
	targets := []RolePermission{{Permission: memberTarget, RoleSlug: "member"}}
	for _, condition := range []any{object{"$eq": "contractor@acme.com"}, object{"$in": []any{"contractor@acme.com"}}, object{"$glob": "*@acme.com"}} {
		actor := NewActorPermission(MustAbility([]Rule{allow("delete", "member", object{"userEmail": condition})}), true)
		removeMember := func(email any) []MissingPermission {
			return actor.BoundsViolations(BoundsCheck{Actions: []string{"delete"}, Subject: "member", Fields: object{"userEmail": email}}, targets)
		}
		if missing := removeMember("contractor@acme.com"); len(missing) != 0 {
			t.Errorf("%v: covered member refused: %+v", condition, missing)
		}
		if missing := removeMember("staff@other.com"); len(missing) != 1 {
			t.Errorf("%v: excluded member allowed", condition)
		}
		if missing := removeMember(nil); len(missing) != 1 {
			t.Errorf("%v: member without an email allowed", condition)
		}
	}
}

func TestAssertOutranks_ErrorShape(t *testing.T) {
	if err := legacyAdmin.AssertOutranks(removeIdentity, []RolePermission{{Permission: memberTarget}}); err != nil {
		t.Fatal(err)
	}
	if err := currentMember.AssertOutranks(removeIdentity, []RolePermission{{Permission: adminTarget}}); err != nil {
		t.Fatal(err)
	}

	var apiErr *errutil.Error
	err := legacyMember.AssertOutranks(removeIdentity, []RolePermission{{Permission: adminTarget}})
	if !errors.As(err, &apiErr) {
		t.Fatalf("got %v", err)
	}
	if apiErr.Status != 403 || apiErr.Name != "PermissionBoundaryError" ||
		apiErr.Message != "Failed to remove a more privileged identity. Actor privilege level is not high enough to perform this action" {
		t.Fatalf("got %+v", apiErr)
	}

	check := BoundsCheck{Actions: []string{"delete", "read"}, Subject: "identity", Message: "Failed to remove a more privileged identity"}
	err = currentNobody.AssertOutranks(check, []RolePermission{{Permission: memberTarget}})
	errors.As(err, &apiErr)
	wantMessage := "Failed to remove a more privileged identity. Permission denied: delete on identity. Check that the actor's role grants this permission and that all permission conditions are met."
	if apiErr.Message != wantMessage {
		t.Fatalf("message = %q", apiErr.Message)
	}
	if details, _ := json.Marshal(apiErr.Details); string(details) != `{"missingPermissions":[{"action":"delete","subject":"identity"}]}` {
		t.Fatalf("details = %s", details)
	}
}

func TestAssertCanGrant_ChecksEachRoleAgainstAssignableRole(t *testing.T) {
	assignOnMember := BoundsCheck{Actions: []string{"assign-role"}, Subject: "member", Message: "Refused"}
	if err := currentNobody.AssertOutranks(assignOnMember, nil); err == nil {
		t.Error("expected a member with no roles to still need the change permission")
	}
	if err := currentNobody.AssertCanGrant(assignOnMember, nil); err != nil {
		t.Errorf("expected granting nothing to check nothing, got %v", err)
	}

	onlyViewers := NewActorPermission(MustAbility([]Rule{allow("assign-role", "member", object{"assignableRole": "viewer"})}), true)
	viewer := RolePermission{Permission: memberTarget, RoleSlug: "viewer"}
	editor := RolePermission{Permission: memberTarget, RoleSlug: "editor"}
	if err := onlyViewers.AssertCanGrant(assignOnMember, []RolePermission{viewer}); err != nil {
		t.Errorf("viewer: %v", err)
	}
	if err := onlyViewers.AssertCanGrant(assignOnMember, []RolePermission{viewer, editor}); err == nil {
		t.Error("expected granting editor to be refused")
	}
	if err := onlyViewers.AssertOutranks(assignOnMember, []RolePermission{editor}); err == nil {
		t.Error("expected outranking an editor to be refused")
	}
}
