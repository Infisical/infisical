package picomatch

import (
	"encoding/json"
	"os"
	"testing"
)

// testdata/bash_matches.json holds [pattern, input, matched] rows produced by
// `picomatch.isMatch(input, pattern, { bash: true })`.
func TestBashOptionMatchesPicomatch(t *testing.T) {
	raw, err := os.ReadFile("testdata/bash_matches.json")
	if err != nil {
		t.Fatal(err)
	}
	var rows [][3]any
	if err := json.Unmarshal(raw, &rows); err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		pattern, input, want := row[0].(string), row[1].(string), row[2].(bool)
		matcher, err := Compile(pattern, Options{Bash: true})
		if err != nil {
			t.Fatalf("Compile(%q): %v", pattern, err)
		}
		if got := matcher.Match(input); got != want {
			t.Errorf("pattern %q input %q: got %v, want %v", pattern, input, got, want)
		}
	}
}
