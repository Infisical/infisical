package provider

import "testing"

func TestMatchesSchema(t *testing.T) {
	cases := []struct {
		key, schema string
		want        bool
	}{
		{"ANY", "", true},
		{"INFISICAL_DB", "INFISICAL_{{secretKey}}", true},
		{"OTHER_DB", "INFISICAL_{{secretKey}}", false},
		{"DB_dev", "{{secretKey}}_{{environment}}", true},
		{"DB_prod", "{{secretKey}}_{{environment}}", false},
		{"/app/DB", "/app/{{secretKey}}", true},
		{"/app/nested/DB", "/app/{{secretKey}}", false},
		{"AB", "A{{secretKey}}B", true},
		{"A", "A{{secretKey}}A", false},
		{"X", "{{ secretKey }}", true},
	}
	for _, c := range cases {
		if got := MatchesSchema(c.key, "dev", c.schema); got != c.want {
			t.Errorf("MatchesSchema(%q, %q) = %v, want %v", c.key, c.schema, got, c.want)
		}
	}
}
