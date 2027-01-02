package org

import (
	"testing"

	"github.com/infisical/api/internal/platform/permission/casl"
)

var identityActions = []string{"read", "create", "edit", "delete", "grant-privileges", "revoke-auth", "edit-auth", "create-token", "get-token", "delete-token"}

func TestBuiltInRoleRules_IdentityActions(t *testing.T) {
	admin := casl.MustAbility(BuiltInRoleRules(RoleAdmin))
	member := casl.MustAbility(BuiltInRoleRules(RoleMember))
	for _, action := range identityActions {
		if !admin.Can(action, "identity", nil) {
			t.Errorf("admin cannot %s identity", action)
		}
		memberMay := action == "read" || action == "create" || action == "edit" || action == "delete"
		if got := member.Can(action, "identity", nil); got != memberMay {
			t.Errorf("member %s identity = %v, want %v", action, got, memberMay)
		}
	}
}

func TestBuiltInRoleRules_NoAccessAndCustomGrantNothing(t *testing.T) {
	for _, slug := range []string{RoleNoAccess, RoleCustom, "unknown"} {
		if rules := BuiltInRoleRules(slug); rules != nil {
			t.Errorf("BuiltInRoleRules(%q) = %v, want none", slug, rules)
		}
	}
}

func TestBuiltInRoleRules_AdminOutranksMember(t *testing.T) {
	admin := casl.MustAbility(BuiltInRoleRules(RoleAdmin))
	member := casl.MustAbility(BuiltInRoleRules(RoleMember))
	if missing := casl.ValidatePermissionBoundary(admin, member); len(missing) > 0 {
		t.Errorf("admin lacks %v of member", missing)
	}
	if missing := casl.ValidatePermissionBoundary(member, admin); len(missing) == 0 {
		t.Error("member holds everything admin holds")
	}
}
