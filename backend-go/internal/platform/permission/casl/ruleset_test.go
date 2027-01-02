package casl

import (
	"reflect"
	"testing"
)

func allow(action, subject string, conditions map[string]any) Rule {
	return Rule{Action: StringList{action}, Subject: StringList{subject}, Conditions: conditions}
}

func deny(action, subject string) Rule {
	return Rule{Action: StringList{action}, Subject: StringList{subject}, Inverted: true}
}

func TestMergeRules_PutsDenyRulesLastKeepingOrder(t *testing.T) {
	a1, c1 := allow("read", "secrets", nil), deny("edit", "secrets")
	a2, c2 := allow("edit", "folders", nil), deny("read", "folders")
	merged := MergeRules([]Rule{a1, c1}, []Rule{a2, c2})
	if !reflect.DeepEqual(merged, []Rule{a1, a2, c1, c2}) {
		t.Fatalf("got %+v", merged)
	}
	if len(MergeRules()) != 0 {
		t.Fatal("expected no rules for no sets")
	}
}

var alice = TemplateIdentity{ID: "i1", Username: "alice", Metadata: map[string]string{"team": "blue"}, Auth: map[string]any{}}

func TestInterpolate_FillsIdentityPlaceholders(t *testing.T) {
	rules := []Rule{allow("read", "secrets", object{
		"secretPath": object{"$glob": "/home/{{identity.username}}/**"},
		"team":       "{{identity.metadata.team}}",
		"id":         "{{identity.id}}",
	})}
	result, err := Interpolate(rules, alice)
	if err != nil {
		t.Fatal(err)
	}
	want := object{"secretPath": object{"$glob": "/home/alice/**"}, "team": "blue", "id": "i1"}
	if !reflect.DeepEqual(result[0].Conditions, want) {
		t.Fatalf("got %+v", result[0].Conditions)
	}
	if rules[0].Conditions["team"] != "{{identity.metadata.team}}" {
		t.Fatal("expected the input rules to be left unchanged")
	}
}

func TestInterpolate_RulesWithoutPlaceholdersAreReturnedAsIs(t *testing.T) {
	rules := []Rule{allow("read", "secrets", object{"environment": "prod"}), deny("edit", "secrets")}
	result, err := Interpolate(rules, alice)
	if err != nil {
		t.Fatal(err)
	}
	if &result[0] != &rules[0] {
		t.Fatal("expected the same rules, not a copy")
	}
}

func TestInterpolate_MissingAttributesRenderBackAsPlaceholders(t *testing.T) {
	rules := []Rule{allow("read", "secrets", object{
		"team": "{{identity.metadata.missing}}", "region": "{{identity.auth.region}}", "other": "{{identity.auth.other}}",
	})}

	withAuth := TemplateIdentity{ID: "i1", Username: "u", Auth: map[string]any{"region": "eu"}}
	filled, err := Interpolate(rules, withAuth)
	if err != nil {
		t.Fatal(err)
	}
	want := object{"team": "{{identity.metadata.missing}}", "region": "eu", "other": "{{identity.auth.other}}"}
	if !reflect.DeepEqual(filled[0].Conditions, want) {
		t.Errorf("with auth: got %+v", filled[0].Conditions)
	}

	unfilled, err := Interpolate(rules, TemplateIdentity{ID: "i1", Username: "u"})
	if err != nil {
		t.Fatal(err)
	}
	want = object{"team": "{{identity.metadata.missing}}", "region": "", "other": ""}
	if !reflect.DeepEqual(unfilled[0].Conditions, want) {
		t.Errorf("without auth: got %+v", unfilled[0].Conditions)
	}
}

func TestInterpolate_EscapesValuesLikeHandlebars(t *testing.T) {
	rules := []Rule{allow("read", "secrets", object{"owner": "{{identity.username}}"})}
	result, err := Interpolate(rules, TemplateIdentity{Username: "a&b=c'd`e<f>"})
	if err != nil {
		t.Fatal(err)
	}
	if got := result[0].Conditions["owner"]; got != "a&amp;b&#x3D;c&#x27;d&#x60;e&lt;f&gt;" {
		t.Fatalf("got %q", got)
	}
}

func TestRenderRules_BlockHelpers(t *testing.T) {
	template := "{{#if identity.metadata.env}}{{ identity.metadata.env }}{{else}}dev{{/if}}"
	rules := []Rule{allow("read", "secrets", object{"environment": template})}

	withoutEnv, err := renderRules(rules, object{"identity": object{"metadata": object{}}})
	if err != nil {
		t.Fatal(err)
	}
	withEnv, err := renderRules(rules, object{"identity": object{"metadata": object{"env": "prod"}}})
	if err != nil {
		t.Fatal(err)
	}
	if withoutEnv[0].Conditions["environment"] != "dev" || withEnv[0].Conditions["environment"] != "prod" {
		t.Fatalf("got %v and %v", withoutEnv[0].Conditions, withEnv[0].Conditions)
	}
}

func TestRenderRules_UnsupportedSyntaxIsAnError(t *testing.T) {
	for _, template := range []string{"{{#bogus x}}a{{/bogus}}", "{{unknownHelper identity.id 'x'}}", "{{#if identity.id}}open", "{{identity.id"} {
		rules := []Rule{allow("read", "secrets", object{"environment": template})}
		if _, err := renderRules(rules, alice.context()); err == nil {
			t.Errorf("%q: expected an error", template)
		}
	}
}

func trimNamespace(t *testing.T, namespace, pattern string) string {
	t.Helper()
	template := "{{ trimSuffix identity.auth.kubernetes.namespace }}"
	if pattern != "" {
		template = "{{ trimSuffix identity.auth.kubernetes.namespace '" + pattern + "' }}"
	}
	rules := []Rule{allow("read", "secrets", object{"environment": template})}
	result, err := renderRules(rules, object{"identity": object{"auth": object{"kubernetes": object{"namespace": namespace}}}})
	if err != nil {
		t.Fatal(err)
	}
	return result[0].Conditions["environment"].(string)
}

func TestTrimSuffix(t *testing.T) {
	cases := []struct{ namespace, pattern, want string }{
		{"myapp-pr-1", "-pr-*", "myapp"},
		{"myapp-pr-42", "-pr-*", "myapp"},
		{"myapp", "-pr-*", "myapp"},
		{"myapp-mr-1", "-pr-*", "myapp-mr-1"},
		{"app-pr-1", "-*", "app-pr"},
		{"myapp-prod", "-prod", "myapp"},
		{"myapp", "-prod", "myapp"},
		{"myapp-pr-1", "-{pr,mr}-*", "myapp"},
		{"myapp-pr-1", "-pr-?", "myapp"},
		{"{{identity.auth.kubernetes.namespace}}", "-pr-*", "{{identity.auth.kubernetes.namespace}}"},
		{"", "-pr-*", ""},
		{"myapp-pr-1", "-pr-+(", "myapp-pr-1"},
		{"myapp-pr-1", "", "myapp-pr-1"},
		{"myapp-1-2-3-4-5", "-*-*-*-*-*", "myapp"},
		{"myapp-1-2-3-4-5", "-?-?-?-?-?", "myapp"},
		{"myapp-1-2-3-4-5-6", "-*-*-*-*-*-*", "myapp-1-2-3-4-5-6"},
		{"myapp-1-2-3-4-5-6", "-?-?-?-?-?-?", "myapp-1-2-3-4-5-6"},
		{"myapp-a-b", "-**-**", "myapp"},
		{"myapp-a-b-c", "-**-**-**", "myapp-a-b-c"},
		{"myapp-pr-1-2-3-4-5", "-{pr,mr}-*-*-*-*-*", "myapp"},
		{"my*app*x*y*z*w-pr-1", "-pr-*", "my*app*x*y*z*w"},
	}
	for _, c := range cases {
		if got := trimNamespace(t, c.namespace, c.pattern); got != c.want {
			t.Errorf("trimSuffix(%q, %q) = %q, want %q", c.namespace, c.pattern, got, c.want)
		}
	}
}

func TestStripPrefix(t *testing.T) {
	rules := []Rule{allow("read", "secrets", object{"environment": "{{stripPrefix identity.username 'svc-'}}"})}
	result, err := Interpolate(rules, TemplateIdentity{Username: "svc-billing"})
	if err != nil {
		t.Fatal(err)
	}
	if result[0].Conditions["environment"] != "billing" {
		t.Fatalf("got %v", result[0].Conditions)
	}
}

func TestInterpolateStored_KeepsRulesThatReadAuthClaims(t *testing.T) {
	guarded := allow("read", "secrets", object{"account": "{{identity.auth.aws.accountId}}"})
	rules := []Rule{guarded, allow("edit", "secrets", object{"owner": "{{identity.username}}"})}
	result, err := InterpolateStored(rules, TemplateIdentity{ID: "i1", Username: "alice"})
	if err != nil {
		t.Fatal(err)
	}
	want := []Rule{guarded, allow("edit", "secrets", object{"owner": "alice"})}
	if !reflect.DeepEqual(result, want) {
		t.Fatalf("got %+v", result)
	}

	plain := []Rule{allow("read", "secrets", nil)}
	result, err = InterpolateStored(plain, TemplateIdentity{})
	if err != nil || !reflect.DeepEqual(result, plain) {
		t.Fatalf("got %+v, %v", result, err)
	}

	onlyUsername := []Rule{allow("read", "secrets", object{"owner": "{{identity.username}}"})}
	result, err = InterpolateStored(onlyUsername, TemplateIdentity{Username: "alice"})
	if err != nil || result[0].Conditions["owner"] != "alice" {
		t.Fatalf("got %+v, %v", result, err)
	}
}

func TestNarrowRules(t *testing.T) {
	conditions := object{"environment": "prod"}
	narrowedTo := func(action []string, subject string, conditions map[string]any) Rule {
		return Rule{Action: action, ActionIsList: true, Subject: StringList{subject}, Conditions: conditions}
	}
	denied := deny("edit", "members")

	cases := []struct {
		name      string
		rules     []Rule
		allowlist []SubjectActions
		want      []Rule
	}{
		{
			"drops allow rules on subjects out of scope",
			[]Rule{allow("read", "secrets", nil), allow("read", "members", nil)},
			[]SubjectActions{{"secrets", []string{"read"}}},
			[]Rule{narrowedTo([]string{"read"}, "secrets", nil)},
		},
		{
			"narrows actions and keeps conditions",
			[]Rule{{Action: StringList{"read", "delete"}, Subject: StringList{"secrets"}, Conditions: conditions}, allow("delete", "secrets", nil)},
			[]SubjectActions{{"secrets", []string{"read"}}},
			[]Rule{narrowedTo([]string{"read"}, "secrets", conditions)},
		},
		{
			"expands manage to the allowed actions",
			[]Rule{allow("manage", "secrets", nil)},
			[]SubjectActions{{"secrets", []string{"read", "edit"}}},
			[]Rule{narrowedTo([]string{"read", "edit"}, "secrets", nil)},
		},
		{
			"expands the all subject to every allowed subject",
			[]Rule{allow("manage", "all", nil)},
			[]SubjectActions{{"secrets", []string{"read"}}, {"folders", []string{"edit"}}},
			[]Rule{narrowedTo([]string{"read"}, "secrets", nil), narrowedTo([]string{"edit"}, "folders", nil)},
		},
		{
			"keeps deny rules",
			[]Rule{allow("read", "secrets", nil), denied},
			[]SubjectActions{{"secrets", []string{"read"}}},
			[]Rule{narrowedTo([]string{"read"}, "secrets", nil), denied},
		},
		{
			"splits a rule over several subjects",
			[]Rule{{Action: StringList{"read"}, Subject: StringList{"secrets", "members", "folders"}}},
			[]SubjectActions{{"secrets", []string{"read"}}, {"folders", []string{"read"}}},
			[]Rule{narrowedTo([]string{"read"}, "secrets", nil), narrowedTo([]string{"read"}, "folders", nil)},
		},
	}
	for _, c := range cases {
		if got := NarrowRules(c.rules, c.allowlist); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %+v", c.name, got)
		}
	}
}
