package models

import (
	"reflect"
	"testing"
)

type list = []any

func TestSplitAndFormatPolicyValues(t *testing.T) {
	cases := []struct {
		in        string
		split     []string
		formatted string
	}{
		{"a,b", []string{"a", "b"}, "a, b"},
		{" a ,, b ,", []string{"a", "b"}, "a, b"},
		{"repo:{main,dev},other", []string{"repo:{main,dev}", "other"}, "repo:{main,dev}, other"},
		{"", nil, ""},
	}
	for _, tc := range cases {
		if got := SplitPolicyValues(tc.in); len(got) != len(tc.split) || (len(got) > 0 && !reflect.DeepEqual(got, tc.split)) {
			t.Errorf("SplitPolicyValues(%q) = %q, want %q", tc.in, got, tc.split)
		}
		if got := FormatPolicyValues(tc.in); got != tc.formatted {
			t.Errorf("FormatPolicyValues(%q) = %q, want %q", tc.in, got, tc.formatted)
		}
	}
}

func TestAudienceMatchesPolicy(t *testing.T) {
	cases := []struct {
		name     string
		audience any
		policy   string
		want     bool
	}{
		{"exact string", "infisical", "infisical", true},
		{"glob", "eng-platform", "eng-*", true},
		{"glob across a slash", "https://kubernetes.default.svc", "https://*", true},
		{"other string", "api", "infisical", false},
		{"array entry", list{"api", "infisical"}, "infisical", true},
		{"glob after a non-matching entry", list{"api", "eng-platform"}, "eng-*", true},
		{"array without a match", list{"api", "vault"}, "infisical", false},
		{"empty array", list{}, "infisical", false},
		{"nested array", list{list{"infisical"}}, "infisical", false},
		{"boolean", false, "infisical", false},
		{"boolean true", true, "infisical", false},
		{"boolean entry", list{"other", false}, "infisical", false},
		{"number", float64(42), "infisical", false},
		{"number entry", list{"other", float64(42)}, "infisical", false},
		{"object", map[string]any{"aud": "infisical"}, "infisical", false},
		{"object entry", list{"other", map[string]any{"aud": "infisical"}}, "infisical", false},
		{"missing", nil, "infisical", false},
	}
	for _, tc := range cases {
		if got := AudienceMatchesPolicy(tc.audience, tc.policy); got != tc.want {
			t.Errorf("%s: AudienceMatchesPolicy(%v, %q) = %v", tc.name, tc.audience, tc.policy, got)
		}
	}
}

func TestSingleClaimMatchesPolicy(t *testing.T) {
	cases := []struct {
		value  any
		policy string
		want   bool
	}{
		{"infisical", "infisical", true},
		{"eng-platform", "eng-*", true},
		{"api", "infisical", false},
		{true, "true", true},
		{float64(42), "42", true},
		{list{"infisical"}, "infisical", false},
		{list{"api", "infisical"}, "infisical", false},
		{map[string]any{"sub": "infisical"}, "infisical", false},
		{nil, "infisical", false},
	}
	for _, tc := range cases {
		if got := SingleClaimMatchesPolicy(tc.value, tc.policy); got != tc.want {
			t.Errorf("SingleClaimMatchesPolicy(%v, %q) = %v", tc.value, tc.policy, got)
		}
	}
}

func TestBoundClaimMatchesPolicy(t *testing.T) {
	cases := []struct {
		key    string
		value  any
		policy string
		want   bool
	}{
		{"sub", "allowed", "allowed", true},
		{"sub", "other", "allowed", false},
		{"sub", list{"allowed", "other"}, "allowed", false},
		{"iss", list{"https://trusted", "https://other"}, "https://trusted", false},
		{"jti", list{"abc", "token-123"}, "token-123", false},
		{"groups", list{"ops", "devs"}, "devs", true},
		{"groups", list{"ops"}, "devs", false},
	}
	for _, tc := range cases {
		if got := boundClaimMatchesPolicy(tc.key, tc.value, tc.policy); got != tc.want {
			t.Errorf("boundClaimMatchesPolicy(%q, %v, %q) = %v", tc.key, tc.value, tc.policy, got)
		}
	}
}

func TestClaimMatchesPolicy(t *testing.T) {
	cases := []struct {
		name   string
		value  any
		policy string
		want   bool
	}{
		{"exact string", "infisical", "infisical", true},
		{"glob", "eng-platform", "eng-*", true},
		{"other string", "api", "infisical", false},
		{"true", true, "true", true},
		{"false", false, "false", true},
		{"false against true", false, "true", false},
		{"true against false", true, "false", false},
		{"boolean against a word", false, "infisical", false},
		{"boolean entry against a word", list{"other", false}, "infisical", false},
		{"integer", float64(42), "42", true},
		{"fraction", 42.5, "42.5", true},
		{"other number", float64(42), "43", false},
		{"number prefix", float64(42), "42abc", false},
		{"padded number", float64(42), "042", false},
		{"array entry", list{"api", "infisical"}, "infisical", true},
		{"glob after a non-matching entry", list{"api", "eng-platform"}, "eng-*", true},
		{"boolean entries", list{false, true}, "true", true},
		{"number entries", list{float64(1), float64(42)}, "42", true},
		{"array without a match", list{"api", "vault"}, "infisical", false},
		{"empty array", list{}, "infisical", false},
		{"nested array", list{list{"infisical"}}, "infisical", false},
		{"object entry", list{"api", map[string]any{"iss": "evil"}}, "infisical", false},
		{"object", map[string]any{"iss": "evil"}, "infisical", false},
	}
	for _, tc := range cases {
		if got := ClaimMatchesPolicy(tc.value, tc.policy); got != tc.want {
			t.Errorf("%s: ClaimMatchesPolicy(%v, %q) = %v", tc.name, tc.value, tc.policy, got)
		}
	}
}

func TestClaimByPath(t *testing.T) {
	claims := map[string]any{
		"repo":       "org/app",
		"kubernetes": map[string]any{"namespace": "default", "pod": map[string]any{"name": "web"}},
		"groups":     list{"ops"},
		"nothing":    nil,
	}
	cases := []struct {
		path  string
		want  any
		found bool
	}{
		{"repo", "org/app", true},
		{"kubernetes.namespace", "default", true},
		{"kubernetes.pod.name", "web", true},
		{"kubernetes.missing", nil, false},
		{"repo.length", nil, false},
		{"groups.0", nil, false},
		{"nothing", nil, true},
		{"absent", nil, false},
	}
	for _, tc := range cases {
		got, found := ClaimByPath(claims, tc.path)
		if found != tc.found || !reflect.DeepEqual(got, tc.want) {
			t.Errorf("ClaimByPath(%q) = %v, %v", tc.path, got, found)
		}
	}
}
