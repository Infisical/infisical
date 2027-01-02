package handler

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/anthropic"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

func body(t *testing.T, raw string) *writeBody {
	t.Helper()
	var b writeBody
	if err := json.Unmarshal([]byte(raw), &b); err != nil {
		t.Fatal(err)
	}
	return &b
}

func firstIssue(t *testing.T, err error) errutil.Issue {
	t.Helper()
	var invalid *errutil.ValidationError
	if !errors.As(err, &invalid) || len(invalid.Issues) == 0 {
		t.Fatalf("expected a validation error, got %v", err)
	}
	return invalid.Issues[0]
}

func TestParseCreate(t *testing.T) {
	definition, _ := registry.Get(models.ProviderAnthropic)

	in, err := parseCreate(body(t, `{"name":" my-conn ","method":"api-key","credentials":{"apiKey":" k ","extra":1},"description":" d "}`), definition)
	if err != nil {
		t.Fatal(err)
	}
	if *in.name != "my-conn" || in.credentials["apiKey"] != "k" || len(in.credentials) != 1 || *in.description != "d" {
		t.Fatalf("unexpected parse: %+v", in)
	}

	cases := []struct{ name, body, message, field string }{
		{"unknown method", `{"name":"a","method":"oauth","credentials":{"apiKey":"k"}}`, "Invalid discriminator value. Expected 'api-key'", "method"},
		{"uppercase name", `{"name":"My Conn","method":"api-key","credentials":{"apiKey":"k"}}`, "name field can only contain lowercase letters, numbers, and hyphens", "name"},
		{"empty key", `{"name":"a","method":"api-key","credentials":{"apiKey":" "}}`, "API Key required", "credentials"},
		{"gateway unsupported", `{"name":"a","method":"api-key","credentials":{"apiKey":"k"},"gatewayId":"7b6a4f3e-6a2f-4f0e-9b0a-0d3c1f2e4a5b"}`, "Not supported for Anthropic Connections", "gatewayId"},
		{"platform managed unsupported", `{"name":"a","method":"api-key","credentials":{"apiKey":"k"},"isPlatformManagedCredentials":true}`, "Not supported for Anthropic Connections", "isPlatformManagedCredentials"},
		{"rotation unsupported", `{"name":"a","method":"api-key","credentials":{"apiKey":"k"},"rotation":{"rotationInterval":30}}`, "Not supported for Anthropic Connections", "rotation"},
		{"long description", `{"name":"a","method":"api-key","credentials":{"apiKey":"k"},"description":"` + longText(257) + `"}`, "Description cannot exceed 256 characters", "description"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := parseCreate(body(t, tc.body), definition)
			issue := firstIssue(t, err)
			if issue.Message != tc.message || issue.Path[0] != tc.field {
				t.Fatalf("got %q at %v", issue.Message, issue.Path)
			}
		})
	}
}

func longText(n int) string {
	text := make([]byte, n)
	for i := range text {
		text[i] = 'a'
	}
	return string(text)
}

func TestParseUpdate(t *testing.T) {
	definition, _ := registry.Get(models.ProviderAnthropic)

	in, err := parseUpdate(body(t, `{"description":null,"gatewayId":null}`), definition)
	if err != nil {
		t.Fatal(err)
	}
	if in.name != nil || in.credentials != nil || !in.setDescription || in.description != nil || !in.route.Gateway.Set || in.route.Gateway.ID != nil {
		t.Fatalf("unexpected parse: %+v", in)
	}

	_, err = parseUpdate(body(t, `{"credentials":{"apiKey":""}}`), definition)
	if issue := firstIssue(t, err); issue.Message != "API Key required" {
		t.Fatalf("got %q", issue.Message)
	}
}

func TestOperationName(t *testing.T) {
	cases := map[models.Provider]string{
		models.ProviderAnthropic:     "Anthropic",
		models.ProviderGitHub:        "GitHub",
		models.ProviderGitHubRadar:   "GitHubRadar",
		models.ProviderOnePass:       "OnePassword",
		models.ProviderAzureKeyVault: "AzureKeyVault",
		models.ProviderClickHouse:    "ClickHouse",
	}
	for app, want := range cases {
		if got := operationName(app); got != want {
			t.Errorf("operationName(%s) = %q, want %q", app, got, want)
		}
	}
}
