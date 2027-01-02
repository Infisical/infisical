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

	"github.com/infisical/api/internal/domain/certificates/externalca/handler"
	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/service"
	externalcatest "github.com/infisical/api/internal/domain/certificates/externalca/testing"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type allow struct{}

func (allow) AssertCA(context.Context, *auth.Identity, string, service.ProjectAction, string) error {
	return nil
}
func (allow) ReadableCAs(context.Context, *auth.Identity, string) (func(string) bool, error) {
	return func(string) bool { return true }, nil
}
func (allow) Allows(context.Context, *auth.Identity, string, uuid.UUID, service.ResourceAction) (bool, error) {
	return true, nil
}

type projects struct{ org uuid.UUID }

func (p projects) ProjectOrg(context.Context, string) (*uuid.UUID, error) { return &p.org, nil }

type plan struct{}

func (plan) ForOrg(context.Context, uuid.UUID) (*licensemodels.Plan, error) {
	return licensemodels.RestorePlan(map[string]any{"slug": "enterprise", "maxCas": 10, "pkiEnterpriseCaIntegrations": true})
}
func (plan) CountsAcrossInstance() bool { return false }

type noInternal struct{}

func (noInternal) CountInternal(context.Context, *uuid.UUID) (int, error) { return 0, nil }
func (noInternal) ListInternal(context.Context, *auth.Identity, string) ([]handler.InternalCA, error) {
	return nil, nil
}

type connections struct{ cloudflare uuid.UUID }

func (c connections) FindSummary(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*appconnmodels.Summary, error) {
	if id != c.cloudflare {
		return nil, nil //nolint:nilnil // absent connection
	}
	return &appconnmodels.Summary{Record: appconnmodels.Record{ID: id, App: appconnmodels.ProviderCloudflare}}, nil
}
func (c connections) ConnectForProject(ctx context.Context, _ *auth.Identity, id uuid.UUID, _ string, _ appconnmodels.Provider) (*appconnmodels.Revealed, error) {
	return c.Reveal(ctx, id, pgtx.Replica)
}
func (c connections) Reveal(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*appconnmodels.Revealed, error) {
	if id != c.cloudflare {
		return nil, nil //nolint:nilnil // absent connection
	}
	return &appconnmodels.Revealed{Record: appconnmodels.Record{ID: id, App: appconnmodels.ProviderCloudflare}}, nil
}

type fixedProject struct{ id string }

func (p fixedProject) Resolve(_ context.Context, _ *auth.Identity, explicit, _ string) (string, error) {
	if explicit != "" {
		return explicit, nil
	}
	return p.id, nil
}

type auditRecorder struct{ events []handler.AuditEvent }

func (a *auditRecorder) Record(_ context.Context, _ *auth.Identity, event *handler.AuditEvent) error {
	a.events = append(a.events, *event)
	return nil
}

type harness struct {
	mux        http.Handler
	audit      *auditRecorder
	project    string
	cloudflare uuid.UUID
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	org := uuid.New()
	h := &harness{audit: &auditRecorder{}, project: uuid.NewString(), cloudflare: uuid.New()}
	store := externalcatest.NewFakeStore()
	store.OrgOf[h.project] = org
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := service.New(t.Context(), logger, &service.Deps{
		Store: store, Tx: pgtx.NewInMemoryRunner(service.Stores{CAs: store}, store.Snapshot),
		Permission: allow{}, ResourcePermission: allow{}, Projects: projects{org}, Plan: plan{},
		InternalCAs: noInternal{}, Connections: connections{h.cloudflare},
	})
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: org}
	ew := httpx.NewErrorWriter(logger)
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, nil)
	hd := handler.New(svc, fixedProject{h.project}, h.audit)
	for _, typ := range models.Types {
		r.Route("/api/v1/cert-manager/ca/"+string(typ), hd.RegisterType(typ))
	}
	for _, typ := range []models.Type{models.TypeACME, models.TypeAzureADCS} {
		r.Route("/api/v1/pki/ca/"+string(typ), hd.RegisterDeprecatedType(typ))
	}
	r.Route("/api/v1/cert-manager/ca/quota", hd.RegisterQuota)
	r.Route("/api/v1/cert-manager/ca", hd.RegisterGeneral(noInternal{}))
	h.mux = mux
	return h
}

func (h *harness) do(t *testing.T, method, path, body string) (status int, out map[string]any) {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func (h *harness) acmeBody(name, extra string) string {
	return `{"name":"` + name + `","status":"active","configuration":{"dnsAppConnectionId":"` + h.cloudflare.String() +
		`","dnsProviderConfig":{"provider":"cloudflare","hostedZoneId":"zone"},"directoryUrl":"https://acme.example.com/dir","accountEmail":"a@example.com"` + extra + `}}`
}

func TestACMERoutes_Lifecycle(t *testing.T) {
	h := newHarness(t)
	const base = "/api/v1/cert-manager/ca/acme"

	status, created := h.do(t, http.MethodPost, base, h.acmeBody("my-acme", `,"eabKid":"kid","eabHmacKey":"c2VjcmV0"`))
	require.Equal(t, http.StatusOK, status, "%v", created)
	id := created["id"].(string)
	require.Equal(t, "acme", created["type"])
	require.Equal(t, h.project, created["projectId"])
	require.Equal(t, false, created["enableDirectIssuance"])
	cfg := created["configuration"].(map[string]any)
	require.NotContains(t, cfg, "eabHmacKey")
	require.Equal(t, "kid", cfg["eabKid"])
	require.Equal(t, map[string]any{"provider": "cloudflare", "hostedZoneId": "zone"}, cfg["dnsProviderConfig"])

	status, out := h.do(t, http.MethodGet, base+"/"+id, "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, "my-acme", out["name"])

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, base, http.NoBody)
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	var list []map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &list))
	require.Len(t, list, 1)

	status, out = h.do(t, http.MethodPatch, base+"/"+id, `{"name":"renamed","hasDeleteProtection":true}`)
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, "renamed", out["name"])
	require.Equal(t, true, out["hasDeleteProtection"])

	status, out = h.do(t, http.MethodDelete, base+"/"+id, "")
	require.Equal(t, http.StatusBadRequest, status)
	require.Equal(t, `Certificate authority "renamed" has delete protection enabled. Turn off delete protection on the certificate authority before deleting it.`, out["message"])

	status, _ = h.do(t, http.MethodPatch, base+"/"+id, `{"hasDeleteProtection":false}`)
	require.Equal(t, http.StatusOK, status)
	status, out = h.do(t, http.MethodDelete, base+"/"+id, "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, id, out["id"])

	var types []handler.AuditEventType
	for _, e := range h.audit.events {
		types = append(types, e.Type)
	}
	require.Equal(t, []handler.AuditEventType{handler.AuditCreate, handler.AuditGet, handler.AuditList, handler.AuditUpdate, handler.AuditUpdate, handler.AuditDelete}, types)
}

func TestACMERoutes_Validation(t *testing.T) {
	h := newHarness(t)
	status, out := h.do(t, http.MethodPost, "/api/v1/cert-manager/ca/acme", h.acmeBody("Bad_Name", ""))
	require.Equal(t, http.StatusUnprocessableEntity, status, "%v", out)

	status, out = h.do(t, http.MethodPost, "/api/v1/cert-manager/ca/acme", h.acmeBody("ok", `,"dnsResolver":"dns.example.com"`))
	require.Equal(t, http.StatusUnprocessableEntity, status, "%v", out)

	status, out = h.do(t, http.MethodGet, "/api/v1/cert-manager/ca/acme/"+uuid.NewString(), "")
	require.Equal(t, http.StatusNotFound, status, "%v", out)
	require.Equal(t, "NotFound", out["error"])
}

func TestRoutes_NotPorted(t *testing.T) {
	h := newHarness(t)
	status, out := h.do(t, http.MethodPost, "/api/v1/cert-manager/ca/digicert", `{"name":"dc","status":"active","configuration":{}}`)
	require.Equal(t, http.StatusBadRequest, status, "%v", out)
	require.Equal(t, "DigiCert is not supported in this version", out["message"])

	status, out = h.do(t, http.MethodPost, "/api/v1/cert-manager/ca/venafi-tpp", `{"name":"vt","status":"active","configuration":{}}`)
	require.Equal(t, http.StatusNotImplemented, status, "%v", out)

	status, _ = h.do(t, http.MethodGet, "/api/v1/cert-manager/ca/adcs/"+uuid.NewString()+"/templates", "")
	require.Equal(t, http.StatusNotFound, status)
}

func TestQuotaAndGeneralList(t *testing.T) {
	h := newHarness(t)
	status, _ := h.do(t, http.MethodPost, "/api/v1/cert-manager/ca/acme", h.acmeBody("one", ""))
	require.Equal(t, http.StatusOK, status)

	status, out := h.do(t, http.MethodGet, "/api/v1/cert-manager/ca/quota", "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, map[string]any{"used": float64(1), "limit": float64(10)}, out["certificateAuthorities"])
	require.Equal(t, map[string]any{"used": float64(0), "limit": nil}, out["internalCertificateAuthorities"])

	status, out = h.do(t, http.MethodGet, "/api/v1/cert-manager/ca?editableOnly=true", "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Len(t, out["certificateAuthorities"], 1)
}

func TestDeprecatedACMERoutes(t *testing.T) {
	h := newHarness(t)
	const base = "/api/v1/pki/ca/acme"
	q := "?projectId=" + h.project
	withProject := func(body string) string {
		return `{"projectId":"` + h.project + `","enableDirectIssuance":true,` + strings.TrimPrefix(body, "{")
	}

	status, out := h.do(t, http.MethodPost, base, h.acmeBody("legacy", ""))
	require.Equal(t, http.StatusUnprocessableEntity, status, "projectId and enableDirectIssuance are required: %v", out)

	status, created := h.do(t, http.MethodPost, base, withProject(h.acmeBody("legacy", "")))
	require.Equal(t, http.StatusOK, status, "%v", created)
	require.Equal(t, "acme", created["type"])
	require.Equal(t, false, created["enableDirectIssuance"])

	status, out = h.do(t, http.MethodGet, base+"/legacy"+q, "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, created["id"], out["id"])

	status, out = h.do(t, http.MethodGet, base+"/missing"+q, "")
	require.Equal(t, http.StatusNotFound, status)
	require.Equal(t, `Could not find certificate authority with name "missing" in project "`+h.project+`"`, out["message"])

	status, out = h.do(t, http.MethodGet, "/api/v1/pki/ca/azure-ad-cs/legacy"+q, "")
	require.Equal(t, http.StatusNotFound, status)
	require.Equal(t, `Could not find external certificate authority with name "legacy" in project "`+h.project+`" and type "azure-ad-cs"`, out["message"])

	status, out = h.do(t, http.MethodDelete, "/api/v1/pki/ca/azure-ad-cs/legacy", `{"projectId":"`+h.project+`"}`)
	require.Equal(t, http.StatusBadRequest, status)
	require.Equal(t, "External certificate authority cannot be deleted", out["message"])

	status, out = h.do(t, http.MethodPatch, base+"/legacy", `{"projectId":"`+h.project+`","name":"legacy-two","status":"disabled"}`)
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, "legacy-two", out["name"])
	require.Equal(t, "disabled", out["status"])

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, base+q, http.NoBody)
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	var list []map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &list))
	require.Len(t, list, 1)
	require.Equal(t, "legacy-two", list[0]["name"])

	status, out = h.do(t, http.MethodDelete, base+"/legacy-two", `{"projectId":"`+h.project+`"}`)
	require.Equal(t, http.StatusOK, status, "%v", out)
	status, _ = h.do(t, http.MethodGet, base+"/legacy-two"+q, "")
	require.Equal(t, http.StatusNotFound, status)

	var types []handler.AuditEventType
	for _, e := range h.audit.events {
		types = append(types, e.Type)
	}
	require.Equal(t, []handler.AuditEventType{handler.AuditCreate, handler.AuditGet, handler.AuditUpdate, handler.AuditList, handler.AuditDelete}, types)
}

func TestAWSPCAValidation(t *testing.T) {
	h := newHarness(t)
	status, out := h.do(t, http.MethodPost, "/api/v1/cert-manager/ca/aws-pca",
		`{"name":"pca","status":"active","configuration":{"appConnectionId":"not-a-uuid","certificateAuthorityArn":" ","region":"mars-1"}}`)
	require.Equal(t, http.StatusUnprocessableEntity, status, "%v", out)
	issues := out["message"].([]any)
	require.Len(t, issues, 3)
	var paths []any
	for _, issue := range issues {
		paths = append(paths, issue.(map[string]any)["path"])
	}
	require.Equal(t, []any{
		[]any{"configuration", "appConnectionId"},
		[]any{"configuration", "certificateAuthorityArn"},
		[]any{"configuration", "region"},
	}, paths)
	require.Equal(t, "Certificate Authority ARN is required", issues[1].(map[string]any)["message"])
}
