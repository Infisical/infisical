package handler

import "testing"

func TestNormalizeReturnPath(t *testing.T) {
	text := func(s string) *string { return &s }
	if got, err := normalizeReturnPath(nil); err != nil || got != "" {
		t.Fatalf("an absent path is allowed: %q, %v", got, err)
	}
	accepted := map[string]string{
		"/organizations/o1/billing":            "/organizations/o1/billing",
		" /organizations/o1/billing?tab=a#top": "/organizations/o1/billing?tab=a#top",
		"/a/../b":                              "/b",
		"/a?next=//x":                          "/a?next=//x",
	}
	for raw, want := range accepted {
		if got, err := normalizeReturnPath(text(raw)); err != nil || got != want {
			t.Errorf("%q: got %q, %v", raw, got, err)
		}
	}
	for _, raw := range []string{"", "organizations", "https://evil.example", "//evil.example", `/\evil.example`, "/a\\b", "/a\tb", "/a//b", "/a\x7f"} {
		if got, err := normalizeReturnPath(text(raw)); err == nil {
			t.Errorf("%q must be refused, got %q", raw, got)
		}
	}
}
