package handler_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/trustedip/handler"
	"github.com/infisical/api/internal/domain/platform/trustedip/service"
	trustediptest "github.com/infisical/api/internal/domain/platform/trustedip/testing"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type fixture struct {
	plan     *license.Plan
	audits   []audit.RecordInput
	auditErr error
}

func (*fixture) AssertTrustedIPs(_ context.Context, actor *auth.Identity, projectID, action string) error {
	if projectID != "project" && projectID != "other" {
		return errutil.NotFound("Project with %s not found", projectID)
	}
	if actor.ActorID == uuid.Nil && action != "read" {
		return errutil.Forbidden("Denied").WithName("PermissionDenied")
	}
	return nil
}
func (*fixture) FindProjectOrg(context.Context, string) (uuid.UUID, error) { return uuid.Nil, nil }
func (f *fixture) GetPlan(context.Context, string) *license.Plan           { return f.plan }
func (*fixture) GetResourceLimits(context.Context, string) license.ResourceLimits {
	return license.NoResourceLimits()
}
func (f *fixture) RecordOrFail(_ context.Context, _ *auth.Identity, in *audit.RecordInput) error {
	f.audits = append(f.audits, *in)
	return f.auditErr
}

func TestRoutes_TrustedIPLifecycle(t *testing.T) {
	plan, err := license.RestorePlan(map[string]any{"ipAllowlisting": true})
	require.NoError(t, err)
	f := &fixture{plan: plan}
	st := trustediptest.NewFakeStore()
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Store: st, Permissions: f, Plans: f, Projects: f})
	h := handler.New(svc, f)
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write,
		Auth: func(_ route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					token := r.Header.Get("Authorization")
					if token == "" {
						w.WriteHeader(http.StatusUnauthorized)
						return
					}
					actor := &auth.Identity{Actor: auth.ActorTypeUser}
					if token == "admin" {
						actor.ActorID = uuid.New()
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), actor)))
				})
			}
		},
	}, nil)
	r.Route("/api/v1/projects", h.Register)
	req := func(method, path, token, body string, status int) string {
		t.Helper()
		in := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
		in.Header.Set("Content-Type", "application/json")
		in.Header.Set("Authorization", token)
		out := httptest.NewRecorder()
		mux.ServeHTTP(out, in)
		require.Equal(t, status, out.Code, out.Body.String())
		return out.Body.String()
	}
	const path = "/api/v1/projects/project/trusted-ips"
	require.JSONEq(t, `{"trustedIps":[]}`, req(http.MethodGet, path, "member", "", 200))
	req(http.MethodPost, path, "", "{}", 401)
	req(http.MethodPost, path, "member", `{"ipAddress":"192.0.2.1","isActive":true}`, 403)
	req(http.MethodPost, path, "admin", `{"ipAddress":"192.0.2.1"}`, 422)
	req(http.MethodPost, path, "admin", `{"ipAddress":"192.0.2.1","isActive":true,"comment":null}`, 422)
	req(http.MethodPost, path, "admin", `{"ipAddress":"192.0.2.1/33","isActive":true}`, 400)
	require.Empty(t, f.audits)
	require.JSONEq(t, `{"trustedIps":[]}`, req(http.MethodGet, path, "member", "", 200))

	var result struct {
		TrustedIP struct {
			ID        uuid.UUID
			IP        string `json:"ipAddress"`
			Type      string
			Prefix    *int
			Active    bool `json:"isActive"`
			Comment   string
			ProjectID string
			CreatedAt string
		}
	}
	body := req(http.MethodPost, path, "admin", `{"ipAddress":" 192.0.2.7/24 ","comment":" initial ","isActive":false}`, 200)
	require.NoError(t, json.Unmarshal([]byte(body), &result))
	row := result.TrustedIP
	require.NotEqual(t, uuid.Nil, row.ID)
	require.Equal(t, "192.0.2.7", row.IP)
	require.Equal(t, "ipv4", row.Type)
	require.Equal(t, 24, *row.Prefix)
	require.False(t, row.Active)
	require.Equal(t, "initial", row.Comment)
	require.Equal(t, "project", row.ProjectID)
	require.Regexp(t, `\.\d{3}Z$`, row.CreatedAt)
	item := path + "/" + row.ID.String()
	require.Contains(t, req(http.MethodGet, path, "member", "", 200), row.ID.String())

	req(http.MethodPatch, item, "admin", `{"ipAddress":"bad"}`, 400)
	req(http.MethodPatch, "/api/v1/projects/other/trusted-ips/"+row.ID.String(), "admin", `{"ipAddress":"::1"}`, 500)
	require.Contains(t, req(http.MethodGet, path, "member", "", 200), row.IP)
	body = req(http.MethodPatch, item, "admin", `{"ipAddress":"2001:DB8::1","isActive":true}`, 200)
	require.Contains(t, body, `"prefix":null`)
	require.Contains(t, body, `"isActive":false`)
	require.Contains(t, body, `"comment":""`)
	require.Contains(t, body, "2001:DB8::1")
	req(http.MethodDelete, item, "member", "", 403)
	require.Contains(t, req(http.MethodGet, path, "member", "", 200), "2001:DB8::1")
	req(http.MethodDelete, item, "admin", "", 200)
	req(http.MethodDelete, item, "admin", "", 500)
	require.JSONEq(t, `{"trustedIps":[]}`, req(http.MethodGet, path, "member", "", 200))

	require.Len(t, f.audits, 3)
	for i, event := range []audit.EventType{audit.EventTypeAddTrustedIp, audit.EventTypeUpdateTrustedIp, audit.EventTypeDeleteTrustedIp} {
		record := &f.audits[i]
		require.Equal(t, event, record.Event.Type)
		require.Equal(t, "project", record.ProjectID)
		require.Equal(t, row.ID.String(), record.Event.Metadata.(map[string]any)["trustedIpId"])
	}
	require.Equal(t, 24, *f.audits[0].Event.Metadata.(map[string]any)["prefix"].(*int))
	require.Equal(t, "2001:DB8::1", f.audits[2].Event.Metadata.(map[string]any)["ipAddress"])

	f.auditErr = errors.New("could not record")
	req(http.MethodPost, path, "admin", `{"ipAddress":"::1","isActive":true}`, 500)
	require.Contains(t, req(http.MethodGet, path, "member", "", 200), "::1")
}
