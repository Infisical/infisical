package scanner

import (
	"os/exec"
	"testing"
	"time"
)

func TestValidateConfig(t *testing.T) {
	if _, err := exec.LookPath("infisical"); err != nil {
		t.Skip("the infisical CLI is not installed")
	}
	s := New(Config{Timeout: time.Minute})
	if err := s.ValidateConfig(t.Context(), "[allowlist]\npaths = ['''^docs/''']\n"); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
	if err := s.ValidateConfig(t.Context(), "[[rules\nid = "); err == nil {
		t.Fatal("malformed config accepted")
	}
}
