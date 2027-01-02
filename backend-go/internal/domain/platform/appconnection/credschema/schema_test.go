package credschema

import (
	"encoding/json"
	"testing"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestObjectParse_CleansAndStrips(t *testing.T) {
	schema := Object{Fields: []Field{
		Required("apiKey", "API Key required"),
		{Name: "port", Kind: Number, Int: true, Default: float64(443)},
		{Name: "note", Kind: String, Optional: true},
	}}
	values, issues := schema.Parse(json.RawMessage(`{"apiKey":"  abc  ","extra":1}`), "credentials")
	if len(issues) != 0 {
		t.Fatalf("unexpected issues: %+v", issues)
	}
	if values["apiKey"] != "abc" || values["port"] != float64(443) || len(values) != 2 {
		t.Fatalf("unexpected values: %+v", values)
	}
}

func TestObjectParse_ReportsZodShapedIssues(t *testing.T) {
	schema := Object{Fields: []Field{
		Required("apiKey", "API Key required"),
		{Name: "instanceUrl", Kind: String, Trim: true, URL: true, URLMsg: "Invalid Instance URL"},
		{Name: "mode", Kind: String, Enum: []string{"a", "b"}},
	}}
	cases := []struct {
		name string
		raw  string
		want errutil.Issue
	}{
		{"missing object", ``, errutil.Issue{Code: "invalid_type", Message: "Required", Path: []any{"credentials"}}},
		{"not an object", `"x"`, errutil.Issue{Code: "invalid_type", Message: "Expected object, received string", Path: []any{"credentials"}}},
		{"missing key", `{"instanceUrl":"https://a.b","mode":"a"}`, errutil.Issue{Code: "invalid_type", Message: "Required", Path: []any{"credentials", "apiKey"}}},
		{"blank after trim", `{"apiKey":"  ","instanceUrl":"https://a.b","mode":"a"}`, errutil.Issue{Code: "too_small", Message: "API Key required", Path: []any{"credentials", "apiKey"}}},
		{"wrong type", `{"apiKey":5,"instanceUrl":"https://a.b","mode":"a"}`, errutil.Issue{Code: "invalid_type", Message: "Expected string, received number", Path: []any{"credentials", "apiKey"}}},
		{"bad url", `{"apiKey":"k","instanceUrl":"nope","mode":"a"}`, errutil.Issue{Code: "invalid_string", Message: "Invalid Instance URL", Path: []any{"credentials", "instanceUrl"}}},
		{"bad enum", `{"apiKey":"k","instanceUrl":"https://a.b","mode":"c"}`, errutil.Issue{Code: "invalid_enum_value", Message: "Invalid enum value. Expected 'a' | 'b', received 'c'", Path: []any{"credentials", "mode"}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, issues := schema.Parse(json.RawMessage(tc.raw), "credentials")
			if len(issues) != 1 {
				t.Fatalf("want one issue, got %+v", issues)
			}
			got := issues[0]
			if got.Code != tc.want.Code || got.Message != tc.want.Message || len(got.Path) != len(tc.want.Path) {
				t.Fatalf("got %+v want %+v", got, tc.want)
			}
		})
	}
}

func TestObjectParse_RefineRunsOnlyWhenFieldsPass(t *testing.T) {
	calls := 0
	schema := Object{
		Fields: []Field{Required("a", "A required")},
		Refine: func(map[string]any) []errutil.Issue {
			calls++
			return []errutil.Issue{{Code: "custom", Message: "nope", Path: []any{"a"}}}
		},
	}
	if _, issues := schema.Parse(json.RawMessage(`{}`), "credentials"); len(issues) != 1 || calls != 0 {
		t.Fatalf("refine ran on a failed object: %+v calls=%d", issues, calls)
	}
	_, issues := schema.Parse(json.RawMessage(`{"a":"x"}`), "credentials")
	if len(issues) != 1 || issues[0].Message != "nope" || len(issues[0].Path) != 2 {
		t.Fatalf("unexpected refine issues: %+v", issues)
	}
}
