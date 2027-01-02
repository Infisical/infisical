package models

import "testing"

func TestParsePlatformVersion(t *testing.T) {
	valid := map[string]Version{
		"v0.162.10":                 {0, 162, 10},
		"0.162.10":                  {0, 162, 10},
		"V1.2.3":                    {1, 2, 3},
		" 0.162.10 ":                {0, 162, 10},
		"0.162.10-nightly-20260721": {0, 162, 10},
		"1.2.3+build.5":             {1, 2, 3},
	}
	for input, want := range valid {
		if got, ok := ParsePlatformVersion(input); !ok || got != want {
			t.Errorf("ParsePlatformVersion(%q) = %v, %v", input, got, ok)
		}
	}
	for _, input := range []string{"", "dev", "a1b2c3d", "1.2", "1.2.3.4", "v1.2.x", "1.2.3nightly"} {
		if _, ok := ParsePlatformVersion(input); ok {
			t.Errorf("ParsePlatformVersion(%q) accepted", input)
		}
	}
}

func TestVersion_NewerThan(t *testing.T) {
	cases := []struct {
		candidate, current Version
		want               bool
	}{
		{Version{1, 0, 0}, Version{0, 999, 999}, true},
		{Version{0, 163, 0}, Version{0, 162, 10}, true},
		{Version{0, 162, 11}, Version{0, 162, 10}, true},
		{Version{0, 162, 10}, Version{0, 162, 10}, false},
		{Version{0, 162, 9}, Version{0, 162, 10}, false},
		{Version{0, 161, 99}, Version{0, 162, 0}, false},
	}
	for _, tc := range cases {
		if got := tc.candidate.NewerThan(tc.current); got != tc.want {
			t.Errorf("%v newer than %v = %v", tc.candidate, tc.current, got)
		}
	}
}

func TestNewCLIRelease(t *testing.T) {
	release, ok := NewCLIRelease("v0.43.131", "2026-07-21T10:00:00Z", "fixes\n#urgent", false, false)
	if !ok || release.Version != "0.43.131" || !release.Urgent || release.PublishedAt.Year() != 2026 {
		t.Fatalf("release = %+v, %v", release, ok)
	}
	if release, _ := NewCLIRelease("v1.0.0", "2026-07-21T10:00:00Z", "notes", false, false); release.Urgent {
		t.Fatal("a release without the marker is not urgent")
	}
	rejected := []struct {
		tag, published    string
		draft, prerelease bool
	}{
		{"v1.0.0", "2026-07-21T10:00:00Z", true, false},
		{"v1.0.0", "2026-07-21T10:00:00Z", false, true},
		{"1.0.0", "2026-07-21T10:00:00Z", false, false},
		{"v1.0.0-rc1", "2026-07-21T10:00:00Z", false, false},
		{"gateway/v1.0.0", "2026-07-21T10:00:00Z", false, false},
		{"v1.0.0", "yesterday", false, false},
	}
	for _, tc := range rejected {
		if _, ok := NewCLIRelease(tc.tag, tc.published, "", tc.draft, tc.prerelease); ok {
			t.Errorf("accepted %+v", tc)
		}
	}
}
