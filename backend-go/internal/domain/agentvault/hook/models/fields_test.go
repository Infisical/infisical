package models_test

import (
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/agentvault/hook/models"
)

func TestURLProblem(t *testing.T) {
	cases := map[string]string{
		"https://hooks.example.com/agent-vault": "",
		"http://10.0.0.1:8080/check":            "",
		"https://[::1]:443/x":                   "",
		"https://a.example.com/p%20q":           "",
		"https://a.example.com/\n":              "This can't contain line breaks or other control characters. Check for a stray newline if you pasted it.",
		"https://a.example.com/a b":             "The hook URL can't contain spaces.",
		"https://{{host}}/x":                    "Variables aren't supported in the hook URL. Enter the URL itself.",
		"ftp://a.example.com":                   "The hook URL must start with https:// or http://, as in https://hooks.example.com/agent-vault.",
		"https:a.example.com":                   "The hook URL must start with https:// or http://, as in https://hooks.example.com/agent-vault.",
		`https://a.example.com\x`:               "Enter a URL without backslashes or stray % signs, as in https://hooks.example.com/agent-vault.",
		"https://a.example.com/100%":            "Enter a URL without backslashes or stray % signs, as in https://hooks.example.com/agent-vault.",
		"https://a%41.example.com/":             "Enter a URL without backslashes or stray % signs, as in https://hooks.example.com/agent-vault.",
		"https:///path":                         "The hook URL isn't a valid URL. Enter the full address, as in https://hooks.example.com/agent-vault.",
		"https://a.example.com:99999/":          "The hook URL isn't a valid URL. Enter the full address, as in https://hooks.example.com/agent-vault.",
		"https://1.2.3.256/":                    "The hook URL isn't a valid URL. Enter the full address, as in https://hooks.example.com/agent-vault.",
		"https://user:pw@a.example.com/":        "The hook URL can't contain a username or password.",
		"https://a.example.com/#frag":           "The hook URL can't contain a fragment (the part after #).",
		"https://a.example.com/?q=1":            "Hook URLs can't include a query string.",
	}
	for raw, want := range cases {
		if got := models.URLProblem(raw); got != want {
			t.Errorf("URLProblem(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestCheckSecret(t *testing.T) {
	cases := map[string]string{
		"":                                    "Enter a secret for the hook.",
		"has space" + strings.Repeat("x", 40): "The hook secret can only use letters, numbers and symbols, with no spaces.",
		"short":                               "The hook secret must be at least 32 characters.",
		strings.Repeat("x", 513):              "The hook secret can be at most 512 characters.",
		strings.Repeat("x", 32):               "",
	}
	for secret, want := range cases {
		issues := models.CheckSecret(secret, "secret")
		got := ""
		if len(issues) > 0 {
			got = issues[0].Message
		}
		if got != want {
			t.Errorf("CheckSecret(%q) = %q, want %q", secret, got, want)
		}
	}
}

func TestCheckNameAndDescription(t *testing.T) {
	if name, issues := models.CheckName("  my-hook ", "name"); name != "my-hook" || len(issues) != 0 {
		t.Fatalf("CheckName = %q %v", name, issues)
	}
	if _, issues := models.CheckName("My Hook", "name"); len(issues) != 1 || issues[0].Message != "Name field can only contain lowercase letters, numbers, and hyphens" {
		t.Fatalf("issues = %v", issues)
	}
	if description, issues := models.CheckDescription("   ", "description"); description != nil || len(issues) != 0 {
		t.Fatal("a blank description is stored as null")
	}
	if _, issues := models.CheckDescription("a\nb", "description"); len(issues) != 1 {
		t.Fatalf("issues = %v", issues)
	}
}
