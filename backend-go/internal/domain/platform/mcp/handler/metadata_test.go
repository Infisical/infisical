package handler_test

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/platform/mcp/handler"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func serveMetadata(t *testing.T, urls handler.ServerURLs, path string) (int, map[string]any) {
	t.Helper()
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write}, nil)
	r.Route("/.well-known/oauth-protected-resource", func(r *route.Router) { handler.RegisterResourceMetadata(r, urls) })
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/.well-known/oauth-protected-resource"+path, http.NoBody))
	var body map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	return rec.Code, body
}

func TestResourceMetadata(t *testing.T) {
	cases := []struct {
		name, serverURL, path, resource string
	}{
		{"site document", "", "/api/mcp", "https://app.example.com/api/mcp"},
		{"server URL document without a server URL", "", "/mcp", "https://app.example.com/api/mcp"},
		{"site document with a server URL", "https://mcp.example.com/mcp", "/api/mcp", "https://app.example.com/api/mcp"},
		{"server URL document with a server URL", "https://mcp.example.com/mcp", "/mcp", "https://mcp.example.com/mcp"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, body := serveMetadata(t, handler.ServerURLs{SiteURL: "https://app.example.com", MCPServerURL: tc.serverURL}, tc.path)
			want := map[string]any{
				"resource":                 tc.resource,
				"authorization_servers":    []any{"https://app.example.com/api/v1/oauth"},
				"scopes_supported":         []any{"secrets:describe", "secrets:read", "secrets:write", "certificate-manager:read", "certificate-manager:write"},
				"bearer_methods_supported": []any{"header"},
			}
			if status != http.StatusOK || !reflect.DeepEqual(body, want) {
				t.Fatalf("%d %v", status, body)
			}
		})
	}
}

func TestResourceMetadataWithoutSiteURL(t *testing.T) {
	status, body := serveMetadata(t, handler.ServerURLs{}, "/api/mcp")
	if status != http.StatusBadRequest || body["message"] != "The Infisical MCP server is unavailable because SITE_URL is not set. Set it to this instance's public URL." {
		t.Fatalf("%d %v", status, body)
	}
}
