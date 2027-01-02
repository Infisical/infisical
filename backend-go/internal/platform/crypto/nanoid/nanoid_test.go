package nanoid

import (
	"strings"
	"testing"
)

func TestNew_DefaultSizeAndAlphabet(t *testing.T) {
	seen := map[string]bool{}
	for range 200 {
		id := New()
		if len(id) != 10 {
			t.Fatalf("len(%q) = %d, want 10", id, len(id))
		}
		for _, c := range id {
			if !strings.ContainsRune(alphaNumericAlphabet, c) {
				t.Fatalf("%q contains %q, outside the alphabet", id, c)
			}
		}
		if seen[id] {
			t.Fatalf("duplicate id %q", id)
		}
		seen[id] = true
	}
}

func TestAlphaNumeric_Sizes(t *testing.T) {
	for _, size := range []int{1, 5, 32, 257} {
		if got := len(AlphaNumeric(size)); got != size {
			t.Errorf("len(AlphaNumeric(%d)) = %d", size, got)
		}
	}
	if got := AlphaNumeric(0); got != "" {
		t.Errorf("AlphaNumeric(0) = %q, want empty", got)
	}
}

func TestAlphaNumeric_UsesWholeAlphabet(t *testing.T) {
	id := AlphaNumeric(20000)
	for _, c := range alphaNumericAlphabet {
		if !strings.ContainsRune(id, c) {
			t.Errorf("%q never drawn in 20000 characters", c)
		}
	}
}
