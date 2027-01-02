package template

import (
	"strings"
	"testing"
)

func TestRender(t *testing.T) {
	data := map[string]any{
		"secretKey": "DB_URL", "environment": "prod", "n": 0, "html": `<a href="x">&'`,
		"user":  map[string]any{"name": "Ada", "tags": []any{"a", "b"}},
		"items": []any{map[string]any{"id": 1}, map[string]any{"id": 2}},
		"empty": []any{}, "yes": true, "no": false,
	}
	upper := map[string]Helper{"uppercase": func(c *HelperCall) (any, error) { return strings.ToUpper(jsString(c.Args[0])), nil }}
	cases := []struct{ name, source, want string }{
		{"plain text", "hello", "hello"},
		{"path", "{{environment}}-{{secretKey}}", "prod-DB_URL"},
		{"nested path and this", "{{user.name}} {{this.user.name}} {{./user/name}}", "Ada Ada Ada"},
		{"missing path is empty", "[{{missing.deep}}]", "[]"},
		{"zero and false print", "{{n}} {{no}}", "0 false"},
		{"escaped", "{{html}}", "&lt;a href&#x3D;&quot;x&quot;&gt;&amp;&#x27;"},
		{"triple and ampersand are raw", "{{{html}}}{{&html}}", `<a href="x">&'<a href="x">&'`},
		{"array joins with commas", "{{user.tags}}", "a,b"},
		{"array length and index", "{{user.tags.length}} {{user.tags.1}}", "2 b"},
		{"helper with arguments", `{{uppercase user.name}} {{uppercase "lit"}}`, "ADA LIT"},
		{"sub-expression", `{{uppercase (lookup user "name")}}`, "ADA"},
		{"if else", "{{#if yes}}y{{else}}n{{/if}}{{#if n}}y{{else}}n{{/if}}{{#if empty}}y{{else}}n{{/if}}", "ynn"},
		{"else if chain", "{{#if no}}a{{else if yes}}b{{else}}c{{/if}}", "b"},
		{"unless", "{{#unless no}}u{{/unless}}", "u"},
		{"each with data", "{{#each items}}{{@index}}:{{id}}{{#unless @last}},{{/unless}}{{/each}}", "0:1,1:2"},
		{"each parent and root", "{{#each items}}{{../environment}}{{@root.secretKey}} {{/each}}", "prodDB_URL prodDB_URL "},
		{"each else", "{{#each empty}}x{{else}}none{{/each}}", "none"},
		{"each block params", "{{#each user.tags as |tag i|}}{{i}}={{tag}};{{/each}}", "0=a;1=b;"},
		{"each over map sorted", "{{#each user}}{{@key}} {{/each}}", "name tags "},
		{"with", "{{#with user}}{{name}}{{/with}}", "Ada"},
		{"block on a value", "{{#user}}{{name}}{{/user}}{{^missing}}none{{/missing}}", "Adanone"},
		{"comments", "a{{! note }}b{{!-- }} --}}c", "abc"},
		{"whitespace control", "a  {{~environment~}}  b", "aprodb"},
		{"standalone block lines are removed", "list:\n{{#each user.tags}}\n- {{this}}\n{{/each}}\nend", "list:\n- a\n- b\nend"},
		{"escaped mustache", `\{{environment}} {{environment}}`, "{{environment}} prod"},
		{"literal segment", "{{user.[name]}}", "Ada"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Render(tc.source, data, Options{Helpers: upper})
			if err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Fatalf("got %q want %q", got, tc.want)
			}
		})
	}
}

func TestRender_NoEscape(t *testing.T) {
	got, err := Render("{{v}}", map[string]any{"v": "a'b"}, Options{NoEscape: true})
	if err != nil || got != "a'b" {
		t.Fatalf("got %q %v", got, err)
	}
}

func TestRender_Errors(t *testing.T) {
	cases := []struct{ source, want string }{
		{"{{unknown arg}}", `Missing helper: "unknown"`},
		{"{{> header}}", "The partial header could not be found"},
	}
	for _, tc := range cases {
		if _, err := Render(tc.source, map[string]any{"arg": 1}, Options{}); err == nil || err.Error() != tc.want {
			t.Errorf("%s: got %v want %s", tc.source, err, tc.want)
		}
	}
	for _, source := range []string{"{{#if a}}", "{{/if}}", "{{#if a}}{{/each}}", "{{a", "{{a b=}}", "{{{{raw}}}}"} {
		if _, err := Parse(source); err == nil {
			t.Errorf("%s: expected a parse error", source)
		}
	}
}

// Ported from backend/src/lib/template/validate-handlebars.test.ts.
func TestValidate(t *testing.T) {
	allow := func(expression string) bool { return strings.Contains(expression, "identity") }
	lenient := ValidateOptions{AllowedExpressions: allow}
	strict := ValidateOptions{AllowedExpressions: allow, RejectUnescaped: true}
	cases := []struct {
		name, source string
		opts         ValidateOptions
		valid        bool
	}{
		{"escaped allowed expression, strict", "{{identity.id}}", strict, true},
		{"escaped allowed expression, lenient", "{{identity.id}}", lenient, true},
		{"strict rejects triple mustache", "{{{identity.id}}}", strict, false},
		{"strict rejects ampersand form", "{{&identity.id}}", strict, false},
		{"lenient allows unescaped", "{{{identity.id}}}", lenient, true},
		{"disallowed expression", "{{secret.value}}", strict, false},
		{"default helper", "{{random 5}}-{{identity.id}}", strict, true},
		{"helper outside a custom list", "{{random 5}}", ValidateOptions{AllowedHelpers: []string{}}, false},
		{"block", "{{#each identity}}x{{/each}}", lenient, false},
		{"comment", "{{! identity }}", lenient, false},
		{"string literal", `{{"identity"}}`, lenient, false},
		{"text only", "plain", strict, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			valid, err := IsValid(tc.source, tc.opts)
			if err != nil || valid != tc.valid {
				t.Fatalf("IsValid: got %v %v want %v", valid, err, tc.valid)
			}
			err = Validate("test", tc.source, tc.opts)
			if tc.valid && err != nil {
				t.Fatalf("Validate: %v", err)
			}
			if !tc.valid && (err == nil || err.Error() != "Template sanitization failed: test") {
				t.Fatalf("Validate: got %v", err)
			}
		})
	}
}
