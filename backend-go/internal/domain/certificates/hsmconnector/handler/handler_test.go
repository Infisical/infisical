package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/hsmconnector/handler"
	"github.com/infisical/api/internal/domain/certificates/hsmconnector/models"
	"github.com/infisical/api/internal/domain/certificates/hsmconnector/service"
	hsmconnectortest "github.com/infisical/api/internal/domain/certificates/hsmconnector/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type allowAll struct{ denied service.Action }

func (p allowAll) AssertConnectors(_ context.Context, _ *auth.Identity, _ string, action service.Action) error {
	if action == p.denied {
		return errutil.Forbidden("You are not allowed to %s on hsm-connectors", action).WithName("PermissionDenied")
	}
	return nil
}
func (allowAll) AssertReadCertificates(context.Context, *auth.Identity, string) error { return nil }
func (allowAll) CanReadCertificateAuthorities(context.Context, *auth.Identity, string) (bool, error) {
	return true, nil
}

type licensed struct{}

func (licensed) HasHsm(context.Context, uuid.UUID) (bool, error) { return true, nil }

type gateways struct{ org, gateway uuid.UUID }

func (g gateways) GatewayOrg(_ context.Context, id uuid.UUID) (*uuid.UUID, error) {
	if id == g.gateway {
		return &g.org, nil
	}
	return nil, nil //nolint:nilnil // absent gateway
}
func (g gateways) PoolOrg(context.Context, uuid.UUID) (*uuid.UUID, error) { return nil, nil } //nolint:nilnil // no pools
func (g gateways) AssertIndividualGatewayAllowed(context.Context, uuid.UUID, uuid.UUID, *uuid.UUID) error {
	return nil
}

type hsm struct{ gateway uuid.UUID }

func (h hsm) TestRoundTrip(context.Context, service.Route, models.Credentials) (*models.TestResult, error) {
	return &models.TestResult{OK: true, Members: []models.TestMember{{
		GatewayID: h.gateway, OK: true, SlotInfo: models.SlotInfo{Manufacturer: "SoftHSM", Model: "v2", Firmware: "2.6"},
	}}}, nil
}
func (hsm) FindKeys(context.Context, service.Route, models.Credentials, models.KeyLabel) ([]models.Key, error) {
	return []models.Key{{KeyID: "0a", KeyAlgorithm: "RSA_3072"}}, nil
}

type plainVault struct{}

func (plainVault) Seal(_ context.Context, _ string, plaintext []byte) ([]byte, error) {
	return plaintext, nil
}
func (plainVault) Open(_ context.Context, _ string, sealed []byte) ([]byte, error) {
	return sealed, nil
}

type fixedProject struct{ id string }

func (p fixedProject) Resolve(_ context.Context, _ *auth.Identity, explicit, _ string) (string, error) {
	if explicit != "" {
		return explicit, nil
	}
	return p.id, nil
}

type auditRecorder struct{ events []handler.AuditEvent }

func (a *auditRecorder) Record(_ context.Context, _ *auth.Identity, event handler.AuditEvent) error {
	a.events = append(a.events, event)
	return nil
}

type harness struct {
	mux     http.Handler
	audit   *auditRecorder
	store   *hsmconnectortest.FakeStore
	project string
	gateway uuid.UUID
}

func newHarness(t *testing.T, denied service.Action) *harness {
	t.Helper()
	org := uuid.New()
	h := &harness{audit: &auditRecorder{}, store: hsmconnectortest.NewFakeStore(), project: uuid.NewString(), gateway: uuid.New()}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: h.store, Tx: pgtx.NewInMemoryRunner(service.Stores{Connectors: h.store}, h.store.Snapshot),
		Permission: allowAll{denied: denied}, Plan: licensed{}, Gateways: gateways{org: org, gateway: h.gateway},
		Hsm: hsm{gateway: h.gateway}, Credentials: plainVault{},
	})
	actor := &auth.Identity{ActorID: uuid.New(), OrgID: org}
	ew := httpx.NewErrorWriter(slog.New(slog.NewTextHandler(io.Discard, nil)))
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if req.Header.Get("Authorization") == "" {
						ew.Write(w, req, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, nil)
	r.Route("/api/v1/cert-manager/hsm-connectors", handler.New(svc, fixedProject{h.project}, h.audit).Register)
	h.mux = mux
	return h
}

func (h *harness) do(t *testing.T, method, path, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, "/api/v1/cert-manager/hsm-connectors"+path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer x")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func (h *harness) create(t *testing.T, name string) map[string]any {
	t.Helper()
	status, out := h.do(t, http.MethodPost, "/", `{"name":"`+name+`","gatewayId":"`+h.gateway.String()+`","credentials":{"slotLabel":"slot-a","pin":"1234"}}`)
	require.Equal(t, http.StatusOK, status, "%v", out)
	return out["hsmConnector"].(map[string]any)
}

func TestHsmConnectorRoutes_Lifecycle(t *testing.T) {
	h := newHarness(t, "")

	created := h.create(t, "primary-hsm")
	id := created["id"].(string)
	require.Equal(t, "primary-hsm", created["name"])
	require.Equal(t, h.project, created["projectId"])
	require.Equal(t, h.gateway.String(), created["gatewayId"])
	require.Equal(t, "slot-a", created["slotLabel"])
	require.NotContains(t, created, "pin")
	require.NotContains(t, created, "encryptedCredentials")
	for _, nullable := range []string{"description", "gatewayPoolId", "keyNamePrefix"} {
		value, present := created[nullable]
		require.True(t, present, nullable)
		require.Nil(t, value, nullable)
	}

	status, out := h.do(t, http.MethodGet, "/", "")
	require.Equal(t, http.StatusOK, status)
	require.Len(t, out["hsmConnectors"], 1)

	status, out = h.do(t, http.MethodGet, "/"+id, "")
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, id, out["hsmConnector"].(map[string]any)["id"])

	status, out = h.do(t, http.MethodPatch, "/"+id, `{"name":"renamed","description":"rack 4"}`)
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, "renamed", out["hsmConnector"].(map[string]any)["name"])
	require.Equal(t, "rack 4", out["hsmConnector"].(map[string]any)["description"])

	status, out = h.do(t, http.MethodPost, "/"+id+"/test", "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, true, out["ok"])
	member := out["members"].([]any)[0].(map[string]any)
	require.Equal(t, map[string]any{"manufacturer": "SoftHSM", "model": "v2", "firmware": "2.6"}, member["slotInfo"])
	require.NotContains(t, member, "errorCode")

	status, out = h.do(t, http.MethodGet, "/"+id+"/keys?label=issuing-ca", "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, []any{map[string]any{"keyId": "0a", "keyAlgorithm": "RSA_3072"}}, out["keys"])

	status, out = h.do(t, http.MethodGet, "/"+id+"/linked-resources", "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, []any{}, out["certificates"])
	require.Equal(t, []any{}, out["certificateAuthorities"])
	require.EqualValues(t, 0, out["totalCount"])

	status, out = h.do(t, http.MethodDelete, "/"+id, "")
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, map[string]any{"id": id}, out)

	status, out = h.do(t, http.MethodGet, "/"+id, "")
	require.Equal(t, http.StatusNotFound, status)
	require.Equal(t, "NotFound", out["error"])

	types := make([]handler.AuditEventType, len(h.audit.events))
	for i, e := range h.audit.events {
		types[i] = e.Type
	}
	require.Equal(t, []handler.AuditEventType{handler.AuditCreate, handler.AuditUpdate, handler.AuditTest, handler.AuditDelete}, types)
	require.Equal(t, []string{"name", "description"}, h.audit.events[1].FieldsUpdated)
	require.True(t, h.audit.events[2].TestOK)
	require.Equal(t, 1, h.audit.events[2].MemberCount)
}

func TestHsmConnectorRoutes_ListIsEmptyArray(t *testing.T) {
	h := newHarness(t, "")
	status, out := h.do(t, http.MethodGet, "/", "")
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, []any{}, out["hsmConnectors"])
}

func TestHsmConnectorRoutes_RejectInvalidBodies(t *testing.T) {
	h := newHarness(t, "")
	gateway := `"gatewayId":"` + h.gateway.String() + `"`
	creds := `"credentials":{"slotLabel":"slot-a","pin":"1234"}`
	cases := map[string]struct{ body, message string }{
		"uppercase name":   {`{"name":"Primary",` + gateway + `,` + creds + `}`, "name field can only contain lowercase letters, numbers, and hyphens"},
		"empty name":       {`{"name":"",` + gateway + `,` + creds + `}`, "name field must be at least 1 lowercase character"},
		"long name":        {`{"name":"` + strings.Repeat("a", 33) + `",` + gateway + `,` + creds + `}`, "name field must be at most 32 lowercase characters"},
		"no gateway":       {`{"name":"primary",` + creds + `}`, "Exactly one of gatewayId or gatewayPoolId must be set"},
		"gateway and pool": {`{"name":"primary",` + gateway + `,"gatewayPoolId":"` + uuid.NewString() + `",` + creds + `}`, "Exactly one of gatewayId or gatewayPoolId must be set"},
		"empty pin":        {`{"name":"primary",` + gateway + `,"credentials":{"slotLabel":"slot-a","pin":""}}`, "String must contain at least 1 character(s)"},
		"long description": {`{"name":"primary","description":"` + strings.Repeat("d", 257) + `",` + gateway + `,` + creds + `}`, "String must contain at most 256 character(s)"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			status, out := h.do(t, http.MethodPost, "/", tc.body)
			require.Equal(t, http.StatusUnprocessableEntity, status, "%v", out)
			require.Equal(t, "ValidationFailure", out["error"])
			require.Equal(t, tc.message, out["message"].([]any)[0].(map[string]any)["message"])
		})
	}
	require.Empty(t, h.audit.events)
	status, out := h.do(t, http.MethodGet, "/", "")
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, []any{}, out["hsmConnectors"])
}

func TestHsmConnectorRoutes_RequireAuth(t *testing.T) {
	h := newHarness(t, "")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/cert-manager/hsm-connectors/", nil))
	require.Equal(t, http.StatusUnauthorized, rec.Code)
}

func TestHsmConnectorRoutes_DeniedDeleteKeepsConnector(t *testing.T) {
	h := newHarness(t, service.ActionDelete)
	id := h.create(t, "primary-hsm")["id"].(string)

	status, out := h.do(t, http.MethodDelete, "/"+id, "")
	require.Equal(t, http.StatusForbidden, status)
	require.Equal(t, "PermissionDenied", out["error"])

	status, _ = h.do(t, http.MethodGet, "/"+id, "")
	require.Equal(t, http.StatusOK, status)
	require.Len(t, h.audit.events, 1)
}

func TestHsmConnectorRoutes_InvalidConnectorID(t *testing.T) {
	h := newHarness(t, "")
	status, out := h.do(t, http.MethodGet, "/not-a-uuid", "")
	require.Equal(t, http.StatusUnprocessableEntity, status, "%v", out)
}
