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
	ssomodels "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/handler"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/service"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/store"
	samlconfigtest "github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/testing"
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
	plan, err := licensemodels.RestorePlan(map[string]any{"samlSSO": true, "groups": true})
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
	configs := samlconfigtest.NewFakeStore()
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: configs, Runner: pgtx.NewInMemoryRunner[store.Store](configs, configs.Snapshot),
		Permission: allowAll{}, License: allowAll{}, Organizations: allowAll{}, Methods: allowAll{},
		Enforcement: allowAll{}, Cipher: allowAll{}, SiteURL: "https://app.example.com",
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
	h := handler.New(svc, a.rec, telemetry{a.rec})
	router.Route("/api/v1/sso/saml", h.Register)
	router.Route("/api/v1/sso", h.RegisterLegacy)
	return a
}

func (a *app) call(t *testing.T, method, path, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	res := httptest.NewRecorder()
	a.mux.ServeHTTP(res, req)
	var decoded map[string]any
	_ = json.Unmarshal(res.Body.Bytes(), &decoded)
	return res.Code, decoded
}

const createBody = `{"authProvider":"okta-saml","isActive":true,"entryPoint":" https://idp.example.com/app/secret-path?token=abc ","issuer":"issuer","cert":"cert","mfaAuthnContexts":["mfa"]}`

func TestConfigRoutes(t *testing.T) {
	a := newApp(t)

	status, created := a.call(t, http.MethodPost, "/api/v1/sso/saml/config", createBody)
	if status != http.StatusOK {
		t.Fatalf("create: %d %v", status, created)
	}
	for _, key := range []string{"id", "orgId", "isActive", "lastUsed", "createdAt", "updatedAt", "authProvider", "mfaSignalAttribute", "mfaAuthnContexts", "mfaAttributeValues"} {
		if _, ok := created[key]; !ok {
			t.Errorf("create response lacks %q", key)
		}
	}
	if len(created) != 10 {
		t.Errorf("create response has extra keys: %v", created)
	}
	audit := a.rec.audits[0]
	metadata := audit.Metadata.(map[string]any)
	if audit.Type != auditlog.EventTypeCreateSamlConfig || metadata["entryPoint"] != "https://idp.example.com/[REDACTED]?token=[REDACTED]" ||
		metadata["organizationName"] != "Acme" || metadata["issuer"] != "issuer" {
		t.Fatalf("audit = %+v", audit)
	}
	if _, sent := metadata["enableGroupSync"]; sent {
		t.Error("audit carries a field the caller did not send")
	}
	if a.rec.events[0]["provider"] != "okta-saml" || a.rec.events[0]["action"] != "create" {
		t.Fatalf("telemetry = %v", a.rec.events[0])
	}

	status, view := a.call(t, http.MethodGet, "/api/v1/sso/saml/config", "")
	if status != http.StatusOK || view["entryPoint"] != "https://idp.example.com/app/secret-path?token=abc" || view["cert"] != "cert" ||
		view["organization"] != view["orgId"] || view["acsUrl"] != "https://app.example.com/api/v1/sso/saml2/"+created["id"].(string) ||
		view["spEntityId"] != "https://app.example.com" || view["enableGroupSync"] != false {
		t.Fatalf("get: %d %v", status, view)
	}

	t.Run("null clears an MFA field and a field left out keeps its value", func(t *testing.T) {
		status, updated := a.call(t, http.MethodPatch, "/api/v1/sso/saml/config", `{"mfaSignalAttribute":" amr "}`)
		if status != http.StatusOK || updated["mfaSignalAttribute"] != "amr" || len(updated["mfaAuthnContexts"].([]any)) != 1 {
			t.Fatalf("update: %d %v", status, updated)
		}
		status, updated = a.call(t, http.MethodPatch, "/api/v1/sso/config", `{"mfaAuthnContexts":null,"cert":"other"}`)
		if status != http.StatusOK || updated["mfaAuthnContexts"] != nil || updated["mfaSignalAttribute"] != "amr" {
			t.Fatalf("update: %d %v", status, updated)
		}
		audit := a.rec.audits[len(a.rec.audits)-1]
		metadata := audit.Metadata.(map[string]any)
		if audit.Type != auditlog.EventTypeUpdateSamlConfig || metadata["certUpdated"] != true || metadata["ssoEnforcementDisabled"] != true {
			t.Fatalf("audit = %+v", audit)
		}
		if _, sent := metadata["mfaAuthnContexts"]; !sent {
			t.Error("audit lacks the cleared field")
		}
		if last := a.rec.events[len(a.rec.events)-1]; last["provider"] != "saml" || last["action"] != "update" {
			t.Fatalf("telemetry = %v", last)
		}
	})

	t.Run("refuses malformed input without changing the config", func(t *testing.T) {
		audits := len(a.rec.audits)
		for _, body := range []string{
			`{"authProvider":"other-saml"}`, `{"mfaSignalAttribute":"  "}`, `{"mfaAttributeValues":["` + strings.Repeat("x", 513) + `"]}`,
		} {
			if status, res := a.call(t, http.MethodPatch, "/api/v1/sso/saml/config", body); status != http.StatusUnprocessableEntity {
				t.Errorf("%s: %d %v", body, status, res)
			}
		}
		if status, res := a.call(t, http.MethodPost, "/api/v1/sso/saml/config", `{"authProvider":"okta-saml","isActive":true}`); status != http.StatusUnprocessableEntity {
			t.Errorf("create without secrets: %d %v", status, res)
		}
		if len(a.rec.audits) != audits {
			t.Error("a refused request wrote an audit log")
		}
	})

	t.Run("an OAuth token reads but does not write", func(t *testing.T) {
		a.caller.AuthMode = auth.AuthModeOAuth
		defer func() { a.caller.AuthMode = auth.AuthModeJWT }()
		if status, _ := a.call(t, http.MethodGet, "/api/v1/sso/config", ""); status != http.StatusOK {
			t.Errorf("get: %d", status)
		}
		if status, _ := a.call(t, http.MethodDelete, "/api/v1/sso/saml/config", ""); status != http.StatusUnauthorized {
			t.Errorf("delete: %d", status)
		}
	})

	t.Run("only the current path deletes", func(t *testing.T) {
		if status, _ := a.call(t, http.MethodDelete, "/api/v1/sso/config", ""); status == http.StatusOK {
			t.Fatal("the deprecated path deleted the config")
		}
		status, deleted := a.call(t, http.MethodDelete, "/api/v1/sso/saml/config", "")
		if status != http.StatusOK || deleted["id"] != created["id"] {
			t.Fatalf("delete: %d %v", status, deleted)
		}
		if audit := a.rec.audits[len(a.rec.audits)-1]; audit.Type != auditlog.EventTypeDeleteSamlConfig {
			t.Fatalf("audit = %+v", audit)
		}
		if status, res := a.call(t, http.MethodGet, "/api/v1/sso/saml/config", ""); status != http.StatusNotFound || res["error"] != "NotFound" {
			t.Fatalf("get after delete: %d %v", status, res)
		}
	})
}
