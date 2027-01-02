package handler_test

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/platform/removedproduct/handler"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func TestTombstoneAnswersGoneForEveryMethodAndSubPath(t *testing.T) {
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write}, nil)
	r.Route("/api/v1/ai/mcp", handler.Tombstone{Message: handler.MCPMessage}.Register)
	r.Route("/api/v1/ssh", handler.Tombstone{Message: handler.SSHMessage}.Register)

	cases := []struct{ method, path, message string }{
		{http.MethodPost, "/api/v1/ai/mcp", handler.MCPMessage},
		{http.MethodPost, "/api/v1/ai/mcp/", handler.MCPMessage},
		{http.MethodPost, "/api/v1/ai/mcp/servers", handler.MCPMessage},
		{http.MethodGet, "/api/v1/ssh/hosts/123/user-cert", handler.SSHMessage},
		{http.MethodDelete, "/api/v1/ssh/certificate-templates/abc", handler.SSHMessage},
		{http.MethodPatch, "/api/v1/ssh", handler.SSHMessage},
		{http.MethodPut, "/api/v1/ssh/ca/1", handler.SSHMessage},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), tc.method, tc.path, http.NoBody))
		if rec.Code != http.StatusGone {
			t.Fatalf("%s %s: status %d, want 410", tc.method, tc.path, rec.Code)
		}
		var body struct {
			StatusCode int    `json:"statusCode"`
			Error      string `json:"error"`
			Message    string `json:"message"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("%s %s: decode: %v", tc.method, tc.path, err)
		}
		if body.StatusCode != http.StatusGone || body.Error != "Gone" || body.Message != tc.message {
			t.Fatalf("%s %s: body %+v", tc.method, tc.path, body)
		}
	}
}
