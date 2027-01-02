package unported_test

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/agentvault/unported"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func TestUnportedRoutesAnswerNotImplemented(t *testing.T) {
	mux := chi.NewRouter()
	ew := httpx.NewErrorWriter(slog.New(slog.NewTextHandler(io.Discard, nil)))
	passThrough := func(route.AuthSpec) func(http.Handler) http.Handler {
		return func(next http.Handler) http.Handler { return next }
	}
	spec := route.NewSpec()
	r := route.NewRouter(mux, &route.Hooks{WriteError: ew.Write, Auth: passThrough}, spec)
	r.Route("/api/v1/agent-vault/sessions", unported.RegisterSessions)
	r.Route("/api/v1/agent-vault/session", unported.RegisterSessionToken)
	r.Route("/api/v1/agent-vault/proxy", unported.RegisterProxyAgent)
	r.Route("/api/v1/agent-vault/mcp-gateways", unported.RegisterMcpGateways)
	r.Route("/api/v1/agent-vault/oauth", unported.RegisterOauth)
	r.Route("/api/v1/agent-vault/mcp", unported.RegisterMcp)
	unported.RegisterRoot(r)
	_ = spec.Document()

	const id = "4f1c6a52-2b7e-4d8a-9d7a-3c0a8f0e2b11"
	for _, tc := range []struct{ method, path, operationID string }{
		{http.MethodGet, "/api/v1/agent-vault/sessions", "listAgentVaultSessions"},
		{http.MethodPost, "/api/v1/agent-vault/sessions/" + id + "/revoke", "revokeAgentVaultSession"},
		{http.MethodGet, "/api/v1/agent-vault/sessions/" + id + "/logs/tail", "tailAgentVaultSessionLogs"},
		{http.MethodPost, "/api/v1/agent-vault/session/revoke", "revokeAgentVaultSessionByToken"},
		{http.MethodPost, "/api/v1/agent-vault/proxy/heartbeat", "agentVaultProxyHeartbeat"},
		{http.MethodPost, "/api/v1/agent-vault/proxy/services/" + id + "/credential-refresh", "refreshAgentVaultServiceCredential"},
		{http.MethodDelete, "/api/v1/agent-vault/mcp-gateways/" + id, "deleteAgentVaultMcpGateway"},
		{http.MethodGet, "/api/v1/agent-vault/oauth/authorizations/" + id, "getAgentVaultOauthAuthorization"},
		{http.MethodPost, "/api/v1/agent-vault/mcp/authorizations/deny", "denyAgentVaultMcpAuthorization"},
		{http.MethodGet, "/api/v1/agent-vault/mcp/oauth/authorize", "authorizeAgentVaultMcp"},
		{http.MethodGet, "/.well-known/oauth-authorization-server/api/v1/agent-vault/mcp/oauth", "getAgentVaultMcpOauthAuthorizationServerMetadata"},
		{http.MethodPost, "/api/agent-vault/projects/" + id + "/mcp", "agentVaultManagedMcpEndpoint"},
	} {
		t.Run(tc.operationID, func(t *testing.T) {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
			if rec.Code != http.StatusNotImplemented {
				t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
			}
			var body struct {
				Error   string `json:"error"`
				Message string `json:"message"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if body.Error != "NotImplemented" {
				t.Fatalf("body %+v", body)
			}
		})
	}
}
