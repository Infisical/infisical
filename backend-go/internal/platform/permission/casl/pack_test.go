package casl

import (
	"reflect"
	"testing"
)

func TestUnpackRules_ReadsStoredRolePermissions(t *testing.T) {
	packed := `[["read,edit","secrets",{"environment":"dev"}],["delete","secrets",0,1],["read","member"]]`
	rules, err := UnpackRules([]byte(packed))
	if err != nil {
		t.Fatal(err)
	}
	want := []Rule{
		{Action: StringList{"read", "edit"}, Subject: StringList{"secrets"}, Conditions: map[string]any{"environment": "dev"}},
		{Action: StringList{"delete"}, Subject: StringList{"secrets"}, Inverted: true},
		{Action: StringList{"read"}, Subject: StringList{"member"}},
	}
	for i := range want {
		want[i].ActionIsList, want[i].SubjectIsList = true, true
	}
	if !reflect.DeepEqual(rules, want) {
		t.Fatalf("got %+v", rules)
	}

	repacked, err := PackRules(rules)
	if err != nil {
		t.Fatal(err)
	}
	if string(repacked) != packed {
		t.Fatalf("repacked as %s", repacked)
	}
}

func TestUnpackRules_EmptyInputIsNoRules(t *testing.T) {
	for _, input := range []string{"", "null", "[]"} {
		rules, err := UnpackRules([]byte(input))
		if err != nil || len(rules) != 0 {
			t.Errorf("UnpackRules(%q) = %v, %v", input, rules, err)
		}
	}
}

func TestUnpackRules_RejectsMalformedInput(t *testing.T) {
	for _, input := range []string{`{"a":1}`, `[[]]`, `[[1,"secrets"]]`} {
		if _, err := UnpackRules([]byte(input)); err == nil {
			t.Errorf("UnpackRules(%q): expected an error", input)
		}
	}
}

func TestFiltersFor_SplitsAllowAndForbidAndFlipsOperators(t *testing.T) {
	ability := MustAbility([]Rule{
		{Action: StringList{"read"}, Subject: StringList{"certificates"}, Conditions: map[string]any{
			"commonName": map[string]any{"$glob": "*.example.com"}, "status": "active",
		}},
		{Action: StringList{"read"}, Subject: StringList{"certificates"}, Inverted: true, Conditions: map[string]any{
			"friendlyName": map[string]any{"$in": []any{"a", "b"}}, "altNames": map[string]any{"$ne": "x*"},
		}},
		{Action: StringList{"read"}, Subject: StringList{"certificates"}},
		{Action: StringList{"manage"}, Subject: StringList{"certificates"}, Conditions: map[string]any{"status": "revoked"}},
	})

	filters := ability.FiltersFor("read", "certificates")
	wantAllow := []FieldFilters{{
		"commonName": {{Operator: "LIKE", Value: "*.example.com", IsPattern: true}},
		"status":     {{Operator: "=", Value: "active"}},
	}}
	wantForbid := []FieldFilters{{
		"friendlyName": {{Operator: "NOT IN", Value: []any{"a", "b"}, IsInverted: true}},
		"altNames":     {{Operator: "LIKE", Value: "x*", IsPattern: true, IsInverted: true}},
	}}
	if !reflect.DeepEqual(filters.Allow, wantAllow) {
		t.Errorf("allow = %+v", filters.Allow)
	}
	if !reflect.DeepEqual(filters.Forbid, wantForbid) {
		t.Errorf("forbid = %+v", filters.Forbid)
	}
}
