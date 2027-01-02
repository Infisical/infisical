package casl

import "testing"

func TestIsGlobSubsetOfGlob(t *testing.T) {
	cases := []struct {
		parent, subset string
		want           bool
	}{
		// identical patterns
		{"/", "/", true}, {"/apps", "/apps", true}, {"/apps/**", "/apps/**", true}, {"**", "**", true},
		// subset narrower than parent
		{"/apps/**", "/apps/foo", true}, {"/apps/**", "/apps/foo/bar", true}, {"/apps/**", "/apps/foo/bar/baz", true},
		{"/apps/*", "/apps/foo", true}, {"/apps/**", "/apps/*", true}, {"/**", "/apps/**", true},
		{"/**", "/apps/foo", true}, {"**", "/apps/foo", true}, {"/apps/**", "/apps/", true}, {"/apps/**", "/apps", true},
		// subset broader than parent
		{"/apps/*", "/apps/**", false}, {"/apps/*", "/apps/*/foo", false}, {"/apps/foo", "/apps/*", false},
		{"/apps/foo", "/apps/**", false}, {"/apps/**", "/**", false}, {"/secret/**", "/**", false},
		// disjoint literal segments
		{"/apps/*", "/secret/*", false}, {"/apps/**", "/secret/**", false}, {"/foo/bar", "/foo/baz", false},
		// intra-segment wildcards
		{"/hello/**", "/hello**", false}, {"/hello*", "/hello*", true},
		// unsupported metacharacters reject the subset claim (escalation guard)
		{"/@(public|shared)/*", "/public/**", false}, {"/@(public|shared)/*", "/shared/**", false},
		{"/+(foo|bar)/*", "/foo/**", false}, {"/+(foo|bar)/*", "/bar/**", false}, {"/!(public)/*", "/admin/**", false},
		{"/?(opt)/*", "/opt/**", false}, {"/*(a|b)/*", "/a/**", false}, {"/{a,b}/*", "/a/**", false},
		{"/{a,b,c}/**", "/{a,b}/**", false}, {"/[ab]/*", "/a/**", false}, {"/h?llo/*", "/hello/**", false},
		{"/foo*/*", "/foobar/**", false}, {"/**", "/@(a|b)/**", false}, {"/**", "/{a,b}/**", false},
		{"/**", "/[ab]/**", false}, {"/**", "/foo?/**", false}, {"/public/**", "/public/@(foo|bar)", false},
		{"/public/**", "/public/{foo,bar}", false}, {"/backend/*/folder", "/backend/x|/folder", false},
		{"/**", "/a|b", false}, {"/**", `/a\b`, false},
		// "*" never matches an empty segment
		{"/*", "/", false}, {"/apps/*", "/apps/", false}, {"/apps/*/x", "/apps//x", false},
		// identical extglob/brace/charclass patterns
		{"/@(public|shared)/*", "/@(public|shared)/*", true}, {"/+(foo|bar)/**", "/+(foo|bar)/**", true},
		{"/!(public)/*", "/!(public)/*", true}, {"/?(opt)/*", "/?(opt)/*", true}, {"/{a,b}/**", "/{a,b}/**", true},
		{"/[ab]/**", "/[ab]/**", true}, {"/h?llo/*", "/h?llo/*", true}, {"/foo*/*", "/foo*/*", true},
	}
	for _, c := range cases {
		if got := IsGlobSubsetOfGlob(c.parent, c.subset); got != c.want {
			t.Errorf("IsGlobSubsetOfGlob(parent=%q, subset=%q) = %v, want %v", c.parent, c.subset, got, c.want)
		}
	}
}

func TestLiteralPrefix(t *testing.T) {
	cases := [][2]string{
		{"/apps/foo", "/apps/foo"}, {"/apps/*", "/apps/"}, {"/apps/**", "/apps/"}, {"/**", "/"}, {"**", ""},
		{"*foo", ""}, {"/@(secret|restricted)/**", "/"}, {"/+(foo|bar)/**", "/"}, {"/!(public)/**", "/"},
		{"/?(opt)/**", "/"}, {"/foo(bar)/**", "/foo"},
	}
	for _, c := range cases {
		if got := LiteralPrefix(c[0]); got != c[1] {
			t.Errorf("LiteralPrefix(%q) = %q, want %q", c[0], got, c[1])
		}
	}
}

func TestHaveDisjointLiteralPrefixes(t *testing.T) {
	cases := []struct {
		a, b string
		want bool
	}{
		{"/apps/*", "/secret/*", true}, {"/apps/**", "/secret/**", true}, {"/foo/bar", "/foo/baz", true},
		{"/foo/bar", "/foo/bar", false}, {"/**", "/secret/**", false}, {"/apps/*", "/apps/**", false},
		{"/@(secret|restricted)/**", "/secret/**", false}, {"/+(foo|bar)/**", "/foo/**", false},
		{"/!(public)/**", "/secret/**", false},
	}
	for _, c := range cases {
		if got := HaveDisjointLiteralPrefixes(c.a, c.b); got != c.want {
			t.Errorf("HaveDisjointLiteralPrefixes(%q, %q) = %v, want %v", c.a, c.b, got, c.want)
		}
	}
}
