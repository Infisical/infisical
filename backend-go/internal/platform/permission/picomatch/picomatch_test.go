package picomatch

import (
	"encoding/json"
	"os"
	"slices"
	"testing"
)

type goldenFile struct {
	Paths []string `json:"paths"`
	Cases []struct {
		Pattern    string   `json:"pattern"`
		IsGlob     bool     `json:"isGlob"`
		Matches    []string `json:"matches"`
		DotMatches []string `json:"dotMatches"`
	} `json:"cases"`
}

// The testdata files (hand-picked patterns and random ones) were produced by the picomatch npm package: `matches` with
// `isMatch(path, pattern, { strictSlashes: false })`, `dotMatches` with `picomatch(pattern, { dot: true })`.
func TestMatch_AgreesWithPicomatch(t *testing.T) {
	for _, file := range []string{"testdata/golden.json", "testdata/fuzz.json"} {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var golden goldenFile
		if err := json.Unmarshal(raw, &golden); err != nil {
			t.Fatal(err)
		}
		for _, c := range golden.Cases {
			if got := IsGlob(c.Pattern); got != c.IsGlob {
				t.Errorf("IsGlob(%q) = %v, picomatch says %v", c.Pattern, got, c.IsGlob)
			}
			plain, _ := Compile(c.Pattern, Options{})
			dotted, _ := Compile(c.Pattern, Options{Dot: true})
			if c.Pattern == "" {
				if plain != nil {
					t.Errorf("expected an empty pattern to be rejected")
				}
				continue
			}
			for _, path := range golden.Paths {
				if got, want := plain.Match(path), slices.Contains(c.Matches, path); got != want {
					t.Errorf("Match(pattern=%q, path=%q) = %v, picomatch says %v", c.Pattern, path, got, want)
				}
				if got, want := dotted.Match(path), slices.Contains(c.DotMatches, path); got != want {
					t.Errorf("Match(pattern=%q, path=%q, dot) = %v, picomatch says %v", c.Pattern, path, got, want)
				}
			}
		}
	}
}

func TestValidate_RejectsPatternOverPicomatchLimit(t *testing.T) {
	if !Validate("/app/**") {
		t.Fatal("expected a short pattern to be valid")
	}
	if Validate(string(make([]byte, MaxPatternLength+1))) {
		t.Fatal("expected an over-long pattern to be invalid")
	}
}
