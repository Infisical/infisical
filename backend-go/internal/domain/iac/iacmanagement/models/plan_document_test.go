package models

import (
	"regexp"
	"strings"
	"testing"
)

func parsedPlan(t *testing.T, doc string) *PlanDocument {
	t.Helper()
	d, err := ParsePlanDocument([]byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func reviewJSON(t *testing.T, doc string, secrets ...string) string {
	t.Helper()
	return string(parsedPlan(t, doc).Review(secrets).Serialize())
}

func TestPlanDocument_CountsReplacementAsAddAndDestroy(t *testing.T) {
	got := parsedPlan(t, `{"resource_changes":[{"change":{"actions":["delete","create"]}},{"change":{"actions":["update"]}},
		{"change":{"actions":["no-op"]}}]}`).Changes()
	if got != (PlanChanges{Add: 1, Change: 1, Destroy: 1}) {
		t.Fatalf("changes = %+v", got)
	}
}

func TestPlanDocument_NeedsApply(t *testing.T) {
	for doc, want := range map[string]bool{
		`{"resource_changes":[{"change":{"actions":["no-op"]}}],"output_changes":{"url":{"actions":["no-op"]}}}`:  false,
		`{"resource_changes":[{"change":{"actions":["no-op"]}}],"output_changes":{"url":{"actions":["update"]}}}`: true,
		`{"resource_changes":[{"change":{"actions":["no-op"]},"previous_address":"null_resource.old"}]}`:          true,
		`{"resource_changes":[{"change":{"actions":["create"]}}]}`:                                                true,
		`{"resource_changes":[{"change":{"actions":["no-op"],"importing":{"id":"bucket-1"}}}]}`:                   true,
		`{"resource_changes":[{"change":{"actions":["forget"]}}]}`:                                                true,
	} {
		if got := parsedPlan(t, doc).NeedsApply(); got != want {
			t.Errorf("NeedsApply(%s) = %v", doc, got)
		}
	}
	imported := parsedPlan(t, `{"resource_changes":[{"change":{"actions":["no-op"],"importing":{"id":"bucket-1"}}}]}`)
	if imported.Changes() != (PlanChanges{}) {
		t.Errorf("an import counted as a change: %+v", imported.Changes())
	}
}

func TestPlanReview_RedactsMarkedValues(t *testing.T) {
	review := reviewJSON(t, `{"resource_changes":[{"address":"aws_db_instance.main","type":"aws_db_instance",
		"provider_name":"registry.opentofu.org/hashicorp/aws","change":{"actions":["update"],
		"before":{"name":"main","password":"old-password","tags":[{"key":"team","value":"old-token"}]},
		"after":{"name":"main","password":"new-password","tags":[{"key":"team","value":"new-token"}]},
		"before_sensitive":{"password":true,"tags":[{"value":true}]},"after_sensitive":{"password":true,"tags":[{"value":true}]}}}]}`)
	if regexp.MustCompile(`old-password|new-password|old-token|new-token`).MatchString(review) {
		t.Errorf("review leaks: %s", review)
	}
	want := `{"name":"main","password":"(sensitive value)","tags":[{"key":"team","value":"(sensitive value)"}]}`
	if strings.Count(review, want) != 2 {
		t.Errorf("before and after not redacted in place: %s", review)
	}

	whole := reviewJSON(t, `{"resource_changes":[{"change":{"actions":["create"],"before":null,"after":{"secret":"s3cr3t"},"after_sensitive":true}}]}`)
	if !strings.Contains(whole, `"before":null`) || !strings.Contains(whole, `"after":"(sensitive value)"`) || strings.Contains(whole, "s3cr3t") {
		t.Errorf("whole value not redacted: %s", whole)
	}
}

func TestPlanReview_LeavesOutPriorStateVariablesAndConfiguration(t *testing.T) {
	review := reviewJSON(t, `{"variables":{"db_password":{"value":"from-variables"}},
		"prior_state":{"values":{"root_module":{"resources":[{"values":{"password":"from-state"}}]}}},
		"configuration":{"provider_config":{"aws":{"expressions":{"secret_key":{"constant_value":"from-config"}}}}},
		"resource_changes":[{"address":"null_resource.a","change":{"actions":["create"],"before":null,"after":{}}}]}`)
	if regexp.MustCompile(`from-variables|from-state|from-config`).MatchString(review) || !strings.Contains(review, "null_resource.a") {
		t.Errorf("review = %s", review)
	}
}

func TestPlanReview_OutputChanges(t *testing.T) {
	d := parsedPlan(t, `{"output_changes":{"url":{"actions":["update"],"before":"http://old","after":"http://new"},
		"token":{"actions":["create"],"before":null,"after":"s3cr3t","after_sensitive":true},
		"same":{"actions":["no-op"],"before":"x","after":"x"}}}`)
	r := d.Review(nil)
	if len(r.OutputChanges) != 2 {
		t.Fatalf("outputs = %d", len(r.OutputChanges))
	}
	url, token := string(StringifyJSON(r.OutputChanges[0])), string(StringifyJSON(r.OutputChanges[1]))
	if !strings.Contains(url, `"name":"url"`) || !strings.Contains(url, `"before":"http://old"`) ||
		!strings.Contains(url, `"after":"http://new"`) || !strings.Contains(url, `"sensitive":false`) {
		t.Errorf("url = %s", url)
	}
	if !strings.Contains(token, `"name":"token"`) || !strings.Contains(token, `"after":"(sensitive value)"`) ||
		!strings.Contains(token, `"sensitive":true`) || strings.Contains(token, "s3cr3t") {
		t.Errorf("token = %s", token)
	}
}

func resourceChangesJSON(n int, actions string, extra string) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = `{"address":"null_resource.r` + itoa(i) + `","mode":"managed"` + extra +
			`,"change":{"actions":` + actions + `,"before":null,"after":null}}`
	}
	return strings.Join(parts, ",")
}

func itoa(i int) string { return JSNumberString(float64(i)) }

func TestPlanReview_MasksVariablesTheEngineDidNotMark(t *testing.T) {
	r := parsedPlan(t, `{"resource_changes":[{"address":"null_resource.conn","change":{"actions":["create"],"before":null,
		"after":{"triggers":{"conn":"postgres://app:hunter2-canary@db"}}}}],
		"output_changes":{"conn":{"actions":["create"],"before":null,"after":"hunter2-canary"}}}`).Review([]string{"hunter2-canary"})
	parsed, err := ParsePlanReview(r.Serialize())
	if err != nil {
		t.Fatal(err)
	}
	serialized := string(parsed.Serialize())
	if strings.Contains(serialized, "hunter2-canary") || !strings.Contains(serialized, "postgres://app:(sensitive value)@db") ||
		!strings.Contains(string(StringifyJSON(parsed.OutputChanges[0])), `"after":"(sensitive value)"`) {
		t.Errorf("review = %s", serialized)
	}
	if parsed.Changes != (PlanChanges{Add: 1}) || !parsed.NeedsApply {
		t.Errorf("changes = %+v needsApply %v", parsed.Changes, parsed.NeedsApply)
	}
}

func TestPlanReview_ValueBudget(t *testing.T) {
	large := strings.Repeat("v", 1024*1024)
	parts := make([]string, 6)
	for i := range parts {
		parts[i] = `{"address":"null_resource.r` + itoa(i) + `","change":{"actions":["create"],"before":null,"after":{"value":"` + large + `"}}}`
	}
	r := parsedPlan(t, `{"resource_changes":[`+strings.Join(parts, ",")+`]}`).Review(nil)
	if len(r.ResourceChanges) != 6 {
		t.Fatalf("listed %d", len(r.ResourceChanges))
	}
	for i := range 3 {
		if strings.Contains(string(StringifyJSON(r.ResourceChanges[i])), "values_omitted") {
			t.Errorf("change %d lost its values", i)
		}
	}
	last := string(StringifyJSON(r.ResourceChanges[5]))
	if !strings.Contains(last, `"values_omitted":true`) || !strings.Contains(last, `"after":null`) {
		t.Errorf("last = %.200s", last)
	}
	if n := len(r.Serialize()); n >= PlanReviewValueBudgetChars+64*1024 {
		t.Errorf("review is %d bytes", n)
	}
}

func TestPlanReview_ListsAtMostTheLimitAndCountsAll(t *testing.T) {
	r := parsedPlan(t, `{"resource_changes":[`+resourceChangesJSON(PlanReviewMaxResourceChanges+10, `["create"]`, "")+`]}`).Review(nil)
	if len(r.ResourceChanges) != PlanReviewMaxResourceChanges || r.Changes.Add != PlanReviewMaxResourceChanges+10 {
		t.Fatalf("listed %d, add %d", len(r.ResourceChanges), r.Changes.Add)
	}
}

func TestPlanDocument_StateLimit(t *testing.T) {
	over := parsedPlan(t, `{"resource_changes":[`+resourceChangesJSON(StateMaxResources+1, `["no-op"]`, "")+`]}`)
	wantErr(t, over.AssertWithinStateLimit(), "leave 20,001 resources in the project's state, more than the 20,000 a project can hold")
	within := parsedPlan(t, `{"resource_changes":[`+strings.Join([]string{
		resourceChangesJSON(StateMaxResources-1, `["create"]`, ""),
		resourceChangesJSON(1, `["delete","create"]`, ""),
		resourceChangesJSON(5, `["delete"]`, ""),
		resourceChangesJSON(5, `["forget"]`, ""),
		resourceChangesJSON(5, `["delete"]`, `,"deposed":"00000001"`),
		strings.ReplaceAll(resourceChangesJSON(5, `["read"]`, ""), `"mode":"managed"`, `"mode":"data"`),
	}, ",")+`]}`)
	if err := within.AssertWithinStateLimit(); err != nil {
		t.Fatal(err)
	}
}

func TestPlanDocument_RefusesDensePlan(t *testing.T) {
	objects := strings.TrimSuffix(strings.Repeat("{},", 200_000), ",")
	_, err := ParsePlanDocument([]byte(`{"resource_changes":[{"change":{"before":[` + objects + `]}}]}`))
	wantErr(t, err, "far more objects and arrays")
}

func TestPlanReview_LeavesUnchangedOutBeforeTheLimit(t *testing.T) {
	r := parsedPlan(t, `{"resource_changes":[`+strings.Join([]string{
		resourceChangesJSON(PlanReviewMaxResourceChanges+100, `["no-op"]`, ""),
		resourceChangesJSON(1, `["no-op"]`, `,"previous_address":"null_resource.old"`),
		resourceChangesJSON(PlanReviewMaxResourceChanges+4, `["create"]`, ""),
	}, ",")+`]}`).Review(nil)
	if len(r.ResourceChanges) != PlanReviewMaxResourceChanges || r.ResourceChangesOmitted != 5 {
		t.Fatalf("listed %d, omitted %d", len(r.ResourceChanges), r.ResourceChangesOmitted)
	}
	if first := string(StringifyJSON(r.ResourceChanges[0])); !strings.Contains(first, `"previous_address":"null_resource.old"`) {
		t.Errorf("first = %s", first)
	}
	for _, c := range r.ResourceChanges {
		s := string(StringifyJSON(c))
		if strings.Contains(s, `"actions":["no-op"]`) && !strings.Contains(s, "previous_address") {
			t.Fatalf("an unchanged resource was listed: %s", s)
		}
	}
	parsed, err := ParsePlanReview(r.Serialize())
	if err != nil || parsed.ResourceChangesOmitted != 5 {
		t.Fatalf("omitted after parse: %v", err)
	}
}
