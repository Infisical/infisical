package casl

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
)

type object = map[string]any

func TestGlobMatcher_ReusesCompiledMatcher(t *testing.T) {
	if GlobMatcher("/reused/**") != GlobMatcher("/reused/**") {
		t.Fatal("expected the same matcher for the same pattern")
	}
}

func TestGlobMatcher_EvictsOldestWhenFull(t *testing.T) {
	oldest := GlobMatcher("/oldest/**")
	for i := 0; i < MaxCachedGlobMatchers; i++ {
		GlobMatcher(fmt.Sprintf("/filler-%d/**", i))
	}
	if GlobMatcher("/oldest/**") == oldest {
		t.Fatal("expected the oldest pattern to be evicted and recompiled")
	}
	last := fmt.Sprintf("/filler-%d/**", MaxCachedGlobMatchers-1)
	if GlobMatcher(last) != GlobMatcher(last) {
		t.Fatal("expected a recent pattern to stay cached")
	}
}

func secretsAbility() *Ability {
	return MustAbility([]Rule{
		{Action: StringList{"read"}, Subject: StringList{"secrets"}},
		{Action: StringList{"read"}, Subject: StringList{"secrets"}, Inverted: true, Conditions: object{"environment": "dev", "secretPath": "/locked"}},
		{Action: StringList{"edit"}, Subject: StringList{"secrets"}, Conditions: object{"environment": "dev", "secretPath": object{"$glob": "/app/**"}}},
	})
}

func TestCan_ExactPathRuleAppliesToEverySpellingOfTheFolder(t *testing.T) {
	ability := secretsAbility()
	for _, secretPath := range []string{"/locked", "locked", "//locked", "/locked/", "/locked//"} {
		if ability.Can("read", "secrets", object{"environment": "dev", "secretPath": secretPath}) {
			t.Errorf("expected read to be denied for %q", secretPath)
		}
	}
}

func TestCan_GlobRuleAppliesToEverySpellingOfTheFolder(t *testing.T) {
	ability := secretsAbility()
	for _, secretPath := range []string{"/app/api", "app/api", "//app//api", "/app/api/"} {
		if !ability.Can("edit", "secrets", object{"environment": "dev", "secretPath": secretPath}) {
			t.Errorf("expected edit to be allowed for %q", secretPath)
		}
	}
}

func TestCan_RuleSavedWithNonCanonicalPathStillApplies(t *testing.T) {
	for _, conditions := range []object{
		{"secretPath": "//locked"},
		{"secretPath": object{"$eq": "locked/"}},
		{"secretPath": object{"$in": []any{"/other", "//locked"}}},
	} {
		conditions["environment"] = "dev"
		legacy := MustAbility([]Rule{
			{Action: StringList{"read"}, Subject: StringList{"secrets"}},
			{Action: StringList{"read"}, Subject: StringList{"secrets"}, Inverted: true, Conditions: conditions},
		})
		for _, secretPath := range []string{"/locked", "//locked"} {
			if legacy.Can("read", "secrets", object{"environment": "dev", "secretPath": secretPath}) {
				t.Errorf("conditions %v: expected read to be denied for %q", conditions, secretPath)
			}
		}
	}
}

func TestCan_NeRuleSavedWithNonCanonicalPath(t *testing.T) {
	legacy := MustAbility([]Rule{
		{Action: StringList{"read"}, Subject: StringList{"secrets"}, Conditions: object{"secretPath": object{"$ne": "//locked"}}},
	})
	if legacy.Can("read", "secrets", object{"secretPath": "/locked"}) {
		t.Error("expected /locked to be denied")
	}
	if !legacy.Can("read", "secrets", object{"secretPath": "/open"}) {
		t.Error("expected /open to be allowed")
	}
}

func TestCan_LeavesOtherFoldersAndPathlessSubjectsAlone(t *testing.T) {
	ability := secretsAbility()
	if !ability.Can("read", "secrets", object{"environment": "dev", "secretPath": "/locked-out"}) {
		t.Error("expected /locked-out to be readable")
	}
	if !ability.Can("read", "secrets", object{"environment": "dev"}) {
		t.Error("expected a subject without a path to be readable")
	}
	if ability.Can("edit", "secrets", object{"environment": "dev", "secretPath": "/db"}) {
		t.Error("expected /db to not be editable")
	}
}

func TestCan_LastMatchingRuleDecides(t *testing.T) {
	denyThenAllow := MustAbility([]Rule{
		{Action: StringList{"read"}, Subject: StringList{"secrets"}, Inverted: true},
		{Action: StringList{"read"}, Subject: StringList{"secrets"}},
	})
	if !denyThenAllow.Can("read", "secrets", nil) {
		t.Error("expected the later allow rule to win")
	}
	allowThenDeny := MustAbility([]Rule{
		{Action: StringList{"read"}, Subject: StringList{"secrets"}},
		{Action: StringList{"read"}, Subject: StringList{"secrets"}, Inverted: true},
	})
	if allowThenDeny.Can("read", "secrets", nil) {
		t.Error("expected the later deny rule to win")
	}
}

func TestCan_SubjectTypeCheckIgnoresConditions(t *testing.T) {
	ability := MustAbility([]Rule{
		{Action: StringList{"read"}, Subject: StringList{"secrets"}, Conditions: object{"environment": "dev"}},
		{Action: StringList{"edit"}, Subject: StringList{"secrets"}},
		{Action: StringList{"edit"}, Subject: StringList{"secrets"}, Inverted: true, Conditions: object{"environment": "prod"}},
	})
	if !ability.Can("read", "secrets", nil) {
		t.Error("expected a conditional allow to count for a subject-type check")
	}
	if !ability.Can("edit", "secrets", nil) {
		t.Error("expected a conditional deny to be skipped for a subject-type check")
	}
	if ability.Can("edit", "secrets", object{"environment": "prod"}) {
		t.Error("expected the conditional deny to apply to a matching object")
	}
}

func TestCan_ManageAndAllAreWildcards(t *testing.T) {
	ability := MustAbility([]Rule{
		{Action: StringList{ActionManage}, Subject: StringList{"secrets"}},
		{Action: StringList{"read"}, Subject: StringList{SubjectAll}},
	})
	if !ability.Can("delete", "secrets", nil) || !ability.Can("read", "member", nil) {
		t.Error("expected manage and all to match any action and subject")
	}
	if ability.Can("delete", "member", nil) {
		t.Error("expected delete on member to be denied")
	}
}

func TestCan_ListFieldOperators(t *testing.T) {
	ability := MustAbility([]Rule{
		{Action: StringList{"read"}, Subject: StringList{"secrets"}, Conditions: object{"secretTags": object{"$in": []any{"a", "b"}}}},
		{Action: StringList{"edit"}, Subject: StringList{"secrets"}, Conditions: object{"secretTags": object{"$all": []any{"a", "b"}}}},
		{Action: StringList{"create"}, Subject: StringList{"identity"}, Conditions: object{"metadata": object{"$elemMatch": object{"key": "team", "value": object{"$eq": "infra"}}}}},
	})
	if !ability.Can("read", "secrets", object{"secretTags": []string{"x", "b"}}) {
		t.Error("expected $in to match when any tag is listed")
	}
	if ability.Can("read", "secrets", object{"secretTags": []string{"x"}}) {
		t.Error("expected $in to fail when no tag is listed")
	}
	if !ability.Can("edit", "secrets", object{"secretTags": []string{"b", "a", "c"}}) || ability.Can("edit", "secrets", object{"secretTags": []string{"a"}}) {
		t.Error("expected $all to need every listed tag")
	}
	metadata := []map[string]any{{"key": "team", "value": "infra"}}
	if !ability.Can("create", "identity", object{"metadata": metadata}) {
		t.Error("expected $elemMatch to match an item")
	}
	if ability.Can("create", "identity", object{"metadata": []map[string]any{{"key": "team", "value": "web"}}}) {
		t.Error("expected $elemMatch to fail when no item matches")
	}
}

func TestNewAbility_RejectsUnknownOperator(t *testing.T) {
	_, err := NewAbility([]Rule{{Action: StringList{"read"}, Subject: StringList{"secrets"}, Conditions: object{"environment": object{"$bogus": 1}}}})
	if err == nil {
		t.Fatal("expected an error")
	}
}

func TestRule_JSONRoundTrip(t *testing.T) {
	raw := `[{"action":"read","subject":"secrets","conditions":{"environment":"dev"}},{"action":["edit","delete"],"subject":"secrets","inverted":true}]`
	var rules []Rule
	if err := json.Unmarshal([]byte(raw), &rules); err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(rules)
	if err != nil {
		t.Fatal(err)
	}
	if string(encoded) != raw {
		t.Fatalf("got %s", encoded)
	}
}

// testdata/can.json holds random rule sets and checks with the answer @casl/ability gave for each,
// using the TS backend's conditions matcher.
func TestCan_AgreesWithCASL(t *testing.T) {
	raw, err := os.ReadFile("testdata/can.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Rules  []Rule `json:"rules"`
		Checks []struct {
			Action  string         `json:"action"`
			Subject string         `json:"subject"`
			Fields  map[string]any `json:"fields"`
			Can     bool           `json:"can"`
		} `json:"checks"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		ability, err := NewAbility(c.Rules)
		if err != nil {
			t.Fatal(err)
		}
		for _, check := range c.Checks {
			if got := ability.Can(check.Action, check.Subject, check.Fields); got != check.Can {
				rules, _ := json.Marshal(c.Rules)
				t.Errorf("Can(%s, %s, %v) = %v, CASL says %v; rules %s", check.Action, check.Subject, check.Fields, got, check.Can, rules)
			}
		}
	}
}
