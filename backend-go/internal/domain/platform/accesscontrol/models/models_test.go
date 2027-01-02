package models

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

var (
	now    = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	before = now.Add(-time.Millisecond)
	after  = now.Add(time.Millisecond)
)

func TestTemporaryAccess_IsActive(t *testing.T) {
	epoch := time.Unix(0, 0)
	cases := []struct {
		name   string
		access TemporaryAccess
		want   bool
	}{
		{"permanent", RestoreTemporaryAccess(false, &epoch), true},
		{"temporary before its end", RestoreTemporaryAccess(true, &after), true},
		{"temporary at its end", RestoreTemporaryAccess(true, &now), false},
		{"temporary without an end", RestoreTemporaryAccess(true, nil), false},
	}
	for _, c := range cases {
		if got := c.access.IsActive(now); got != c.want {
			t.Errorf("%s: IsActive = %v", c.name, got)
		}
	}
}

func TestParseRange_ReadsMsFormat(t *testing.T) {
	cases := map[string]time.Duration{
		"1h": time.Hour, "7d": 7 * 24 * time.Hour, "30m": 30 * time.Minute, "10s": 10 * time.Second,
		"2 days": 48 * time.Hour, "1.5h": 90 * time.Minute, "100": 100 * time.Millisecond, "1w": 7 * 24 * time.Hour,
		"1y": time.Duration(365.25 * 24 * float64(time.Hour)), "5 MINS": 5 * time.Minute,
	}
	for text, want := range cases {
		if got, ok := ParseRange(text); !ok || got != want {
			t.Errorf("ParseRange(%q) = %v, %v; want %v", text, got, ok, want)
		}
	}
	for _, text := range []string{"", "abc", "1 fortnight", "h", "1h 30m"} {
		if _, ok := ParseRange(text); ok {
			t.Errorf("ParseRange(%q): expected it to be refused", text)
		}
	}
}

func TestTemporaryWindow_RefusesMissingStartOrBadRange(t *testing.T) {
	window, err := TemporaryWindow("1h", &now, "refused")
	if err != nil || !window.EndsAt.Equal(now.Add(time.Hour)) || window.Range != "1h" {
		t.Fatalf("got %+v, %v", window, err)
	}
	for _, c := range []struct {
		rangeText string
		startsAt  *time.Time
	}{{"", &now}, {"1h", nil}, {"soon", &now}} {
		_, err := TemporaryWindow(c.rangeText, c.startsAt, "Temporary mode expects start time and range")
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 400 || apiErr.Message != "Temporary mode expects start time and range" {
			t.Errorf("range %q: got %v", c.rangeText, err)
		}
	}
}

func packed(t *testing.T, rules ...casl.Rule) []byte {
	t.Helper()
	data, err := casl.PackRules(rules)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func readSecrets() casl.Rule {
	return casl.Rule{Action: casl.StringList{"read"}, Subject: casl.StringList{"secrets"}}
}

func TestGrant(t *testing.T) {
	custom, builtIn := RestoreGrant("custom", nil), RestoreGrant("admin", packed(t, readSecrets()))
	if !custom.IsCustom() || builtIn.IsCustom() {
		t.Error("expected only the custom slug to be custom")
	}
	if !builtIn.IsBuiltIn("admin") || builtIn.IsBuiltIn("member") || custom.IsBuiltIn("custom") {
		t.Error("IsBuiltIn: unexpected result")
	}
	if slug, ok := builtIn.BuiltInSlug(); !ok || slug != "admin" {
		t.Errorf("BuiltInSlug = %q, %v", slug, ok)
	}
	if _, ok := custom.BuiltInSlug(); ok {
		t.Error("expected a custom grant to have no built-in slug")
	}
	for _, grant := range []Grant{builtIn, custom} {
		if rules, err := grant.CustomRules(); err != nil || len(rules) != 0 {
			t.Errorf("expected no rules, got %v, %v", rules, err)
		}
	}

	rule := readSecrets()
	rule.Conditions = map[string]any{"environment": "prod"}
	rules, err := CustomGrant(packed(t, rule)).CustomRules()
	if err != nil || len(rules) != 1 || !reflect.DeepEqual(rules[0].Conditions, rule.Conditions) || rules[0].Action[0] != "read" {
		t.Fatalf("got %+v, %v", rules, err)
	}
}

func role(slug string) RoleAssignmentRecord {
	return RoleAssignmentRecord{ID: uuid.New(), Role: slug}
}

func temporaryRole(slug string, endsAt *time.Time) RoleAssignmentRecord {
	record := role(slug)
	record.IsTemporary, record.TemporaryAccessEndTime = true, endsAt
	return record
}

func customRole(slug string) RoleAssignmentRecord {
	id := uuid.New()
	return RoleAssignmentRecord{ID: uuid.New(), Role: CustomSlug, CustomRoleID: &id, CustomRoleSlug: slug}
}

func grantsWith(roles []RoleAssignmentRecord, privileges ...HeldPrivilegeRecord) ActorGrants {
	membership := RestoreHeldMembership(HeldMembershipRecord{
		ID: uuid.New(), Scope: ProjectScope(uuid.New(), "p1"), Actor: Actor{Kind: ActorUser, ID: uuid.New()}, IsActive: true, Roles: roles,
	})
	held := make([]HeldPrivilege, len(privileges))
	for i, privilege := range privileges {
		held[i] = RestoreHeldPrivilege(privilege)
	}
	return RestoreActorGrants([]HeldMembership{membership}, held, nil, "")
}

func builtInSlugs(grants []Grant) []string {
	slugs := make([]string, len(grants))
	for i, grant := range grants {
		slugs[i], _ = grant.BuiltInSlug()
	}
	return slugs
}

func TestActorGrants_Active(t *testing.T) {
	grants := grantsWith([]RoleAssignmentRecord{temporaryRole("ended", &before), temporaryRole("running", &after), temporaryRole("endless", nil)})
	if slugs := builtInSlugs(grants.Active(now)); !reflect.DeepEqual(slugs, []string{"running"}) {
		t.Errorf("active roles = %v", slugs)
	}

	privilege := HeldPrivilegeRecord{ID: uuid.New(), Name: "p", Permissions: packed(t, readSecrets())}
	ended, running := privilege, privilege
	ended.IsTemporary, ended.TemporaryAccessEndTime = true, &before
	running.IsTemporary, running.TemporaryAccessEndTime = true, &after
	if active := grantsWith([]RoleAssignmentRecord{role("member")}, ended, running).Active(now); len(active) != 2 {
		t.Errorf("expected the ended privilege to be dropped, got %d grants", len(active))
	}

	active := grantsWith([]RoleAssignmentRecord{role("member")}, privilege).Active(now)
	if slugs := builtInSlugs(active); !reflect.DeepEqual(slugs, []string{"member", ""}) {
		t.Fatalf("expected roles before privileges, got %v", slugs)
	}
	if rules, err := active[1].CustomRules(); err != nil || len(rules) != 1 || rules[0].Subject[0] != "secrets" {
		t.Errorf("privilege rules = %+v, %v", rules, err)
	}
}

func TestActorGrants_RoleLookups(t *testing.T) {
	grants := grantsWith([]RoleAssignmentRecord{customRole("biller"), role("admin"), temporaryRole("viewer", &before)})
	for slug, want := range map[string]bool{"biller": true, "admin": true, "viewer": false} {
		if got := grants.HasActiveRole(slug, now); got != want {
			t.Errorf("HasActiveRole(%q) = %v", slug, got)
		}
	}

	customAdmin := grantsWith([]RoleAssignmentRecord{customRole("admin")})
	if customAdmin.HasActiveBuiltInRole("admin", now) || !customAdmin.HasActiveRole("admin", now) {
		t.Error("expected a custom role named admin to not count as the built-in admin")
	}
	if !grantsWith([]RoleAssignmentRecord{role("admin")}).HasActiveBuiltInRole("admin", now) {
		t.Error("expected the built-in admin to match")
	}
}

func TestActorGrants_DistinctActiveGrants(t *testing.T) {
	privilege := HeldPrivilegeRecord{ID: uuid.New(), Permissions: packed(t, readSecrets())}
	grants := grantsWith([]RoleAssignmentRecord{role("member"), role("member"), role("no-access"), customRole("biller"), customRole("biller"), temporaryRole("admin", &before)}, privilege)

	distinct := grants.DistinctActiveGrants([]string{"no-access"}, now)
	if slugs := builtInSlugs(distinct); !reflect.DeepEqual(slugs, []string{"member", "", ""}) {
		t.Errorf("got %v", slugs)
	}
	if roles := grants.DistinctActiveRoleGrants([]string{"no-access"}, now); len(roles) != 2 {
		t.Errorf("expected 2 distinct roles, got %d", len(roles))
	}
}

func TestActorGrants_Merge(t *testing.T) {
	first := RestoreActorGrants(grantsWith([]RoleAssignmentRecord{role("admin")}).Memberships(),
		[]HeldPrivilege{RestoreHeldPrivilege(HeldPrivilegeRecord{ID: uuid.New(), Permissions: packed(t, readSecrets())})},
		[]Attribute{{Key: "team", Value: "a"}}, "")
	second := RestoreActorGrants(grantsWith([]RoleAssignmentRecord{role("viewer")}).Memberships(), nil,
		[]Attribute{{Key: "region", Value: "eu"}}, "ci-bot")

	merged := first.Merge(second)
	if len(merged.Memberships()) != 2 || len(merged.Active(now)) != 3 || merged.ActorName() != "ci-bot" {
		t.Fatalf("unexpected merge: %d memberships, %d grants, name %q", len(merged.Memberships()), len(merged.Active(now)), merged.ActorName())
	}
	if attributes := merged.AttributeMap(); !reflect.DeepEqual(attributes, map[string]string{"team": "a", "region": "eu"}) {
		t.Errorf("attributes = %v", attributes)
	}
	if len(first.Memberships()) != 1 || len(second.Memberships()) != 1 {
		t.Error("expected both inputs to be left unchanged")
	}
}

func TestActorGrants_Empty(t *testing.T) {
	var grants ActorGrants
	if grants.HasMembership() || len(grants.Active(now)) != 0 || len(grants.AttributeMap()) != 0 {
		t.Error("expected the zero value to hold nothing")
	}
}

func TestRoleAssignment_DisplayName(t *testing.T) {
	named := customRole("biller")
	named.CustomRoleName = "Billing"
	cases := map[string]RoleAssignmentRecord{"member": role("member"), "Billing": named, "biller": customRole("biller"), "Custom": {Role: CustomSlug}}
	for want, record := range cases {
		if got := RestoreRoleAssignment(record).DisplayName(); got != want {
			t.Errorf("DisplayName = %q, want %q", got, want)
		}
	}
}
