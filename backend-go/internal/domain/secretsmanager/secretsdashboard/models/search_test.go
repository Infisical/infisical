package models

import "testing"

func TestParseSearch(t *testing.T) {
	for _, tc := range []struct{ search, name, path string }{
		{"", "", ""},
		{"https:", "https:", ""},
		{"/", "", "/"},
		{"https:/", "", "/https:"},
		{"https://service.ariba", "service.ariba", "/https:"},
		{"prod/api", "api", "/prod"},
		{"prod/", "", "/prod"},
		{"Prod/api", "api", "/prod"},
		{"a/b/c", "c", "/a/b"},
		{"/prod/api", "api", "/prod"},
	} {
		if got := ParseSearch(tc.search); got != (Search{Name: tc.name, Path: tc.path}) {
			t.Errorf("ParseSearch(%q) = %+v, want name %q path %q", tc.search, got, tc.name, tc.path)
		}
	}
}

func TestPathMatches(t *testing.T) {
	if !PathMatches("/Prod", "/prod") || !PathMatches("/eu/Prod", "/prod") || PathMatches("/production", "/prod") {
		t.Fatal("PathMatches must match an ending segment case-insensitively")
	}
}

func TestInScope(t *testing.T) {
	for _, tc := range []struct {
		path, searchPath, root string
		want                   bool
	}{
		{"/", "/", "/", true},
		{"/db", "/", "/", false},
		{"/app/backend", "/", "/app/backend", true},
		{"/App/Backend", "/", "/app/backend", true},
		{"/app/backend/db", "/", "/app/backend", false},
		{"/", "/", "/app/backend", false},
		{"/app/backend/db", "/db", "/app/backend", true},
		{"/app/backend", "/db", "/app/backend", false},
	} {
		if got := InScope(tc.path, tc.searchPath, tc.root); got != tc.want {
			t.Errorf("InScope(%q, %q, %q) = %v", tc.path, tc.searchPath, tc.root, got)
		}
	}
}

func TestResolveDeepSearch(t *testing.T) {
	folders := []string{"/", "/prod", "/prod/api", "/eu/Staging", "/a/b", "/a/b/c"}
	for _, tc := range []struct {
		search     string
		folders    []string
		name, path string
	}{
		{"https:/", folders, "https:/", ""},
		{"https://service.ariba", folders, "https://service.ariba", ""},
		{"adress1-JDANDEV/", folders, "adress1-JDANDEV/", ""},
		{"https://service.ariba/a_b", folders, "https://service.ariba/a_b", ""},
		{"https://service.ariba/100%", folders, "https://service.ariba/100%", ""},
		{"prod/api", folders, "api", "/prod"},
		{"prod/", folders, "", "/prod"},
		{"prod/a_b", folders, "a_b", "/prod"},
		{"prod/100%", folders, "100%", "/prod"},
		{"a/b/c", folders, "c", "/a/b"},
		{"Staging/db", folders, "db", "/staging"},
		{"/", nil, "", "/"},
		{"https:", folders, "https:", ""},
		{"", folders, "", ""},
	} {
		if got := ResolveDeepSearch(tc.search, tc.folders); got != (Search{Name: tc.name, Path: tc.path}) {
			t.Errorf("ResolveDeepSearch(%q) = %+v, want name %q path %q", tc.search, got, tc.name, tc.path)
		}
	}
}
