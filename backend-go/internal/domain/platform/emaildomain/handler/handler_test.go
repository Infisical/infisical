package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/emaildomain/handler"
	"github.com/infisical/api/internal/domain/platform/emaildomain/service"
	emaildomaintest "github.com/infisical/api/internal/domain/platform/emaildomain/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type fixture struct {
	plan             *license.Plan
	org              uuid.UUID
	txt              []string
	audit, telemetry []audit.EventType
	metadata         []json.RawMessage
}

func (*fixture) AssertEmailDomains(_ context.Context, actor *auth.Identity, action string) error {
	if actor.ActorID == uuid.Nil && action != "read" {
		return errutil.Forbidden("denied").WithName("PermissionDenied")
	}
	return nil
}
func (f *fixture) GetPlan(context.Context, string) *license.Plan { return f.plan }
func (f *fixture) InstancePlan() *license.Plan                   { return f.plan }
func (*fixture) GetResourceLimits(context.Context, string) license.ResourceLimits {
	return license.NoResourceLimits()
}
func (f *fixture) Exists(_ context.Context, id uuid.UUID) (bool, error) { return id == f.org, nil }
func (f *fixture) LookupTXT(context.Context, string) ([]string, error)  { return f.txt, nil }
func (f *fixture) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	f.audit = append(f.audit, in.Event.Type)
	data, _ := json.Marshal(in.Event.Metadata)
	f.metadata = append(f.metadata, data)
}
func (f *fixture) RecordEmailDomain(_ context.Context, _ *auth.Identity, event audit.EventType, _, _ string) {
	f.telemetry = append(f.telemetry, event)
}

type call func(method, path, token, body string, status int) string

func newServer(t *testing.T) (*fixture, call) {
	t.Helper()
	plan, err := license.RestorePlan(map[string]any{"oidcSSO": true})
	require.NoError(t, err)
	f := &fixture{org: uuid.New(), plan: plan}
	st := emaildomaintest.NewFakeStore(emaildomaintest.Organization{ID: f.org, Name: "Root"})
	logger := slog.New(slog.DiscardHandler)
	svc := service.New(t.Context(), logger, &service.Deps{Store: st, Tx: st.Runner(), Permissions: f, Plans: f, Organizations: f, DNS: f})
	writeErr := httpx.NewErrorWriter(logger).Write
	h := handler.New(svc, f, f, writeErr)
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{WriteError: writeErr, Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
		return func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				token := r.Header.Get("Authorization")
				if token == "" {
					writeErr(w, r, errutil.Unauthorized("Token missing"))
					return
				}
				a := &auth.Identity{Actor: auth.ActorTypeUser, AuthMode: auth.AuthModeJWT, OrgID: f.org, RootOrgID: f.org}
				switch token {
				case "admin":
					a.IsSuperAdmin = true
					a.ActorID = uuid.New()
				case "identity":
					a.Actor = auth.ActorTypeIdentity
					a.AuthMode = auth.AuthModeIdentityAccessToken
					a.ActorID = uuid.New()
				case "oauth":
					a.AuthMode = auth.AuthModeOAuth
				}
				for _, mode := range spec.Modes {
					if a.AuthMode == mode {
						next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), a)))
						return
					}
				}
				writeErr(w, r, errutil.Forbidden("Auth mode not allowed"))
			})
		}
	}}, nil)
	h.Register(r)
	h.RegisterAdmin(r)
	return f, func(method, path, token, body string, status int) string {
		t.Helper()
		in := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
		in.Header.Set("Content-Type", "application/json")
		in.Header.Set("Authorization", token)
		out := httptest.NewRecorder()
		mux.ServeHTTP(out, in)
		require.Equal(t, status, out.Code, out.Body.String())
		return out.Body.String()
	}
}

func TestOrgRoutes_CreateVerifyListDeleteAndAudit(t *testing.T) {
	f, req := newServer(t)
	const root = "/api/v1/email-domains"
	require.JSONEq(t, `{"emailDomains":[]}`, req(http.MethodGet, root, "oauth", "", 200))
	req(http.MethodPost, root, "", "{}", 401)
	req(http.MethodPost, root, "oauth", `{"domain":"one.example.com"}`, 403)
	req(http.MethodPost, root, "member", `{"domain":"one.example.com"}`, 403)
	req(http.MethodPost, root, "admin", `{"domain":" "}`, 422)
	req(http.MethodPost, root, "admin", `{"domain":null}`, 422)
	req(http.MethodPost, root, "admin", `{"domain":"no-dot"}`, 400)
	require.JSONEq(t, `{"emailDomains":[]}`, req(http.MethodGet, root, "member", "", 200))
	require.Empty(t, f.audit)

	raw := req(http.MethodPost, root, "identity", `{"domain":" One.EXAMPLE.com "}`, 200)
	var created struct {
		Domain struct {
			ID                 string
			Domain             string
			Status             string
			CreatedAt          string
			VerificationRecord struct{ Type, Name, Value string }
		} `json:"emailDomain"`
	}
	require.NoError(t, json.Unmarshal([]byte(raw), &created))
	d := created.Domain
	require.Equal(t, "pending", d.Status)
	require.Equal(t, "one.example.com", d.Domain)
	require.Equal(t, "TXT", d.VerificationRecord.Type)
	require.Equal(t, "_infisical-verification.one.example.com", d.VerificationRecord.Name)
	require.Regexp(t, `\.\d{3}Z$`, d.CreatedAt)
	require.NotContains(t, raw, "verificationCode")
	require.Contains(t, raw, `"verifiedAt":null`)
	path := root + "/" + d.ID
	req(http.MethodPost, root+"/bad/verify", "admin", "", 422)
	req(http.MethodPost, root+"/"+uuid.NewString()+"/verify", "admin", "", 404)
	require.Contains(t, req(http.MethodPost, path+"/verify", "admin", "", 400), "EMAIL_DOMAIN_DNS_RECORD_MISMATCH")
	require.Contains(t, req(http.MethodGet, root, "member", "", 200), `"status":"pending"`)
	f.txt = []string{"other", d.VerificationRecord.Value}
	require.Contains(t, req(http.MethodPost, path+"/verify", "admin", "", 200), `"status":"verified"`)
	req(http.MethodPost, path+"/verify", "admin", "", 409)
	req(http.MethodDelete, path, "admin", "", 200)
	req(http.MethodDelete, path, "admin", "", 404)
	require.JSONEq(t, `{"emailDomains":[]}`, req(http.MethodGet, root, "member", "", 200))
	require.Equal(t, []audit.EventType{audit.EventTypeCreateEmailDomain, audit.EventTypeVerifyEmailDomain, audit.EventTypeDeleteEmailDomain}, f.audit)
	require.Equal(t, f.audit, f.telemetry)
	require.Len(t, f.metadata, 3)
	for _, metadata := range f.metadata {
		require.JSONEq(t, `{"emailDomainId":"`+d.ID+`","domain":"one.example.com"}`, string(metadata))
	}
}

func TestAdminRoutes_AuthorizeBeforeValidationAndReturnStoredRecords(t *testing.T) {
	f, req := newServer(t)
	const root = "/api/v1/admin/email-domain-management/domains"
	req(http.MethodPost, root, "member", "not-json", 403)
	req(http.MethodGet, root, "oauth", "", 403)
	req(http.MethodGet, root+"?limit=101", "admin", "", 422)
	require.JSONEq(t, `{"emailDomains":[],"total":0}`, req(http.MethodGet, root, "admin", "", 200))
	body := req(http.MethodPost, root, "admin", `{"orgId":"`+f.org.String()+`","domain":" INTERNAL "}`, 200)
	require.Contains(t, body, `"verificationMethod":"admin"`)
	require.NotContains(t, body, `"verificationRecord":`)
	var res struct {
		Domain struct{ ID string } `json:"emailDomain"`
	}
	require.NoError(t, json.Unmarshal([]byte(body), &res))
	require.NotEmpty(t, res.Domain.ID)
	require.Contains(t, req(http.MethodGet, root+"?searchTerm=root", "admin", "", 200), `"orgName":"Root"`)
	req(http.MethodDelete, root+"/"+res.Domain.ID, "admin", "", 200)
	req(http.MethodDelete, root+"/"+res.Domain.ID, "admin", "", 404)
	require.JSONEq(t, `{"emailDomains":[],"total":0}`, req(http.MethodGet, root, "admin", "", 200))
	require.Empty(t, f.audit)
}
