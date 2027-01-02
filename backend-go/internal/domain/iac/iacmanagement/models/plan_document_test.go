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
