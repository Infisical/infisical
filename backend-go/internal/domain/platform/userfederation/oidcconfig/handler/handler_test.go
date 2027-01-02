package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/handler"
	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/service"
	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/store"
	oidcconfigtest "github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/testing"
	ssomodels "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// allowAll stands in for every dependency of the service with one that never refuses.
type allowAll struct{}

func (allowAll) AssertSso(context.Context, *auth.Identity, service.Action) error { return nil }
func (allowAll) GetPlan(context.Context, uuid.UUID) *licensemodels.Plan {
	plan, err := licensemodels.RestorePlan(map[string]any{"oidcSSO": true})
	if err != nil {
		panic(err)
	}
	return plan
}
func (allowAll) FindOrg(_ context.Context, orgID uuid.UUID) (*service.Org, error) {
	return &service.Org{Name: "Acme", Settings: ssomodels.Restore(ssomodels.Record{OrgID: orgID})}, nil
}
func (allowAll) HasVerifiedEmailDomain(context.Context, uuid.UUID) (bool, error) { return true, nil }
func (allowAll) ListActiveMethods(context.Context, uuid.UUID, pgtx.ReadFrom) ([]ssomodels.ActiveMethod, error) {
	return nil, nil
}
func (allowAll) DisableEnforcement(context.Context, *pgtx.Tx, uuid.UUID) (bool, error) {
	return true, nil
}
func (allowAll) Encrypt(_ context.Context, _ uuid.UUID, plaintext []byte) ([]byte, error) {
	return append([]byte("enc:"), plaintext...), nil
}
func (allowAll) Decrypt(_ context.Context, _ uuid.UUID, ciphertext []byte) ([]byte, error) {
	return ciphertext[len("enc:"):], nil
}
func (allowAll) AssertURLAllowed(context.Context, string) error { return nil }
func (allowAll) Verify(context.Context) bool                    { return true }

type recorder struct {
	audits []auditlog.Event
	events []map[string]any
}

func (r *recorder) Record(_ context.Context, _ *auth.Identity, in *auditlog.RecordInput) {
	r.audits = append(r.audits, in.Event)
}

type telemetry struct{ r *recorder }

func (t telemetry) Record(_ context.Context, _ string, properties map[string]any) {
	t.r.events = append(t.r.events, properties)
}

type app struct {
	mux    *chi.Mux
	rec    *recorder
	caller *auth.Identity
}

func newApp(t *testing.T) *app {
	t.Helper()
	a := &app{mux: chi.NewRouter(), rec: &recorder{}, caller: &auth.Identity{AuthMode: auth.AuthModeJWT, OrgID: uuid.New()}}
	configs := oidcconfigtest.NewFakeStore()
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: configs, Runner: pgtx.NewInMemoryRunner[store.Store](configs, configs.Snapshot),
		Permission: allowAll{}, License: allowAll{}, Organizations: allowAll{}, Methods: allowAll{},
		Enforcement: allowAll{}, Cipher: allowAll{}, URLs: allowAll{}, SMTP: allowAll{},
	})
	errors := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	router := route.NewRouter(a.mux, &route.Hooks{
		WriteError: errors.Write,
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if !slices.Contains(spec.Modes, a.caller.AuthMode) {
						errors.Write(w, r, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), a.caller)))
				})
			}
		},
	}, nil)
	router.Route("/api/v1/sso/oidc", handler.New(svc, a.rec, telemetry{a.rec}).Register)
	return a
}

func (a *app) call(t *testing.T, method, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, "/api/v1/sso/oidc/config", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	res := httptest.NewRecorder()
	a.mux.ServeHTTP(res, req)
	var decoded map[string]any
	_ = json.Unmarshal(res.Body.Bytes(), &decoded)
	return res.Code, decoded
}

const createBody = `{"configurationType":"discoveryURL","discoveryURL":" https://idp.example.com/tenant/secret?key=abc ","clientId":" id ","clientSecret":"secret","isActive":true,"allowedEmailDomains":"a.com,b.com","additionalScopes":["groups","openid"]}`

var sanitizedKeys = []string{
	"id", "issuer", "authorizationEndpoint", "configurationType", "discoveryURL", "jwksUri", "tokenEndpoint", "userinfoEndpoint",
	"orgId", "isActive", "allowedEmailDomains", "manageGroupMemberships", "jwtSignatureAlgorithm", "mfaClaimName",
	"mfaAmrValues", "groupsClaimName", "additionalScopes",
}

func assertKeys(t *testing.T, got map[string]any, want []string) {
	t.Helper()
	for _, key := range want {
		if _, ok := got[key]; !ok {
			t.Errorf("response lacks %q", key)
		}
	}
	if len(got) != len(want) {
		t.Errorf("response has %d keys, want %d: %v", len(got), len(want), got)
	}
}

func TestConfigRoutes(t *testing.T) {
	a := newApp(t)

	status, created := a.call(t, http.MethodPost, createBody)
	if status != http.StatusOK {
		t.Fatalf("create: %d %v", status, created)
	}
	assertKeys(t, created, sanitizedKeys)
	if created["discoveryURL"] != "https://idp.example.com/tenant/secret?key=abc" || created["allowedEmailDomains"] != "a.com, b.com" ||
		created["issuer"] != "" || created["jwtSignatureAlgorithm"] != "RS256" || created["mfaClaimName"] != "amr" ||
		created["mfaAmrValues"] != nil || len(created["additionalScopes"].([]any)) != 1 {
		t.Fatalf("created = %v", created)
	}
	audit := a.rec.audits[0]
	metadata := audit.Metadata.(map[string]any)
	if audit.Type != auditlog.EventTypeCreateOidcConfig || metadata["discoveryURL"] != "https://idp.example.com/[REDACTED]?key=[REDACTED]" ||
		metadata["issuer"] != "" || metadata["organizationName"] != "Acme" || metadata["groupsClaimName"] != "groups" {
		t.Fatalf("audit = %+v", audit)
	}
	for _, secret := range []string{"clientId", "clientSecret"} {
		if _, logged := metadata[secret]; logged {
			t.Errorf("audit carries %s", secret)
		}
	}
	if a.rec.events[0]["provider"] != "oidc" || a.rec.events[0]["action"] != "create" {
		t.Fatalf("telemetry = %v", a.rec.events[0])
	}

	status, view := a.call(t, http.MethodGet, "")
	if status != http.StatusOK || view["clientId"] != "id" || view["clientSecret"] != "secret" {
		t.Fatalf("get: %d %v", status, view)
	}
	assertKeys(t, view, append(slices.Clone(sanitizedKeys), "clientId", "clientSecret"))

	status, updated := a.call(t, http.MethodPatch, `{"clientSecret":"rotated","mfaAmrValues":[" mfa "],"additionalScopes":null,"allowedEmailDomains":" c.com , d.com"}`)
	if status != http.StatusOK || updated["additionalScopes"] != nil || updated["allowedEmailDomains"] != "c.com, d.com" {
		t.Fatalf("update: %d %v", status, updated)
	}
	assertKeys(t, updated, sanitizedKeys)
	metadata = a.rec.audits[1].Metadata.(map[string]any)
	if a.rec.audits[1].Type != auditlog.EventTypeUpdateOidcConfig || metadata["clientCredentialsUpdated"] != true ||
		metadata["ssoEnforcementDisabled"] != true || metadata["allowedEmailDomains"] != "c.com, d.com" ||
		!slices.Equal(metadata["mfaAmrValues"].([]string), []string{"mfa"}) {
		t.Fatalf("update audit = %v", metadata)
	}
	if scopes, sent := metadata["additionalScopes"]; !sent || scopes.([]string) != nil {
		t.Errorf("a cleared list should be audited as null, got %v", metadata)
	}
	if _, sent := metadata["isActive"]; sent {
		t.Error("update audit carries a field the caller did not send")
	}

	status, deleted := a.call(t, http.MethodDelete, "")
	if status != http.StatusOK || a.rec.audits[2].Type != auditlog.EventTypeDeleteOidcConfig {
		t.Fatalf("delete: %d %v", status, deleted)
	}
	assertKeys(t, deleted, sanitizedKeys)
	if status, _ = a.call(t, http.MethodGet, ""); status != http.StatusNotFound {
		t.Fatalf("get after delete: %d", status)
	}
}

func TestRejectedBodiesStoreNothing(t *testing.T) {
	bodies := map[string]string{
		"a discovery config without its URL": `{"configurationType":"discoveryURL","clientId":"id","clientSecret":"s","isActive":true}`,
		"a custom config without endpoints":  `{"configurationType":"custom","issuer":"https://idp.example.com","clientId":"id","clientSecret":"s","isActive":true}`,
		"an unknown configuration type":      `{"configurationType":"magic","discoveryURL":"https://idp.example.com","clientId":"id","clientSecret":"s","isActive":true}`,
		"a missing client secret":            `{"configurationType":"discoveryURL","discoveryURL":"https://idp.example.com","clientId":"id","isActive":true}`,
		"a scope with a space":               `{"configurationType":"discoveryURL","discoveryURL":"https://idp.example.com","clientId":"id","clientSecret":"s","isActive":true,"additionalScopes":["a b"]}`,
		"a blank MFA claim name":             `{"configurationType":"discoveryURL","discoveryURL":"https://idp.example.com","clientId":"id","clientSecret":"s","isActive":true,"mfaClaimName":"  "}`,
		"an unknown signature algorithm":     `{"configurationType":"discoveryURL","discoveryURL":"https://idp.example.com","clientId":"id","clientSecret":"s","isActive":true,"jwtSignatureAlgorithm":"none"}`,
		"more than twenty MFA values":        `{"configurationType":"discoveryURL","discoveryURL":"https://idp.example.com","clientId":"id","clientSecret":"s","isActive":true,"mfaAmrValues":[` + strings.TrimSuffix(strings.Repeat(`"v",`, 21), ",") + `]}`,
	}
	for name, body := range bodies {
		t.Run(name, func(t *testing.T) {
			a := newApp(t)
			if status, res := a.call(t, http.MethodPost, body); status != http.StatusUnprocessableEntity && status != http.StatusBadRequest {
				t.Fatalf("got %d %v", status, res)
			}
			if status, _ := a.call(t, http.MethodGet, ""); status != http.StatusNotFound || len(a.rec.audits) != 0 {
				t.Fatalf("a rejected create stored or audited something: %d", status)
			}
		})
	}

	t.Run("a rejected update keeps the config", func(t *testing.T) {
		a := newApp(t)
		a.call(t, http.MethodPost, createBody)
		if status, res := a.call(t, http.MethodPatch, `{"isActive":false,"additionalScopes":["bad\"scope"]}`); status != http.StatusUnprocessableEntity && status != http.StatusBadRequest {
			t.Fatalf("got %d %v", status, res)
		}
		if _, view := a.call(t, http.MethodGet, ""); view["isActive"] != true || len(a.rec.audits) != 1 {
			t.Fatalf("a rejected update changed the config: %v", view)
		}
	})
}

func TestScimAndOAuthTokensAreRefused(t *testing.T) {
	a := newApp(t)
	a.caller.AuthMode = auth.AuthModeOAuth
	for _, method := range []string{http.MethodGet, http.MethodPost, http.MethodPatch, http.MethodDelete} {
		if status, _ := a.call(t, method, createBody); status != http.StatusUnauthorized {
			t.Errorf("%s with an OAuth token: %d", method, status)
		}
	}
}
