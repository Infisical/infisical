package handler

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/alerting/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const id = "59783a19-3f2c-4ec9-baee-5cb8a731dfa1"

type alertsStub struct {
	calls  int
	test   service.TestChannelInput
	err    error
	create service.CreateInput
	update service.UpdateInput
	result *service.ChannelTestResult
}

func (a *alertsStub) Get(context.Context, *auth.Identity, string) (*service.AlertView, error) {
	a.calls++
	return &service.AlertView{HasLastRun: true}, a.err
}
func (a *alertsStub) List(context.Context, *auth.Identity, service.ListInput) ([]service.AlertView, error) {
	a.calls++
	return nil, a.err
}
func (a *alertsStub) CountAlertsBySlackIntegration(context.Context, *auth.Identity, string) (int, error) {
	a.calls++
	return 2, a.err
}
func (a *alertsStub) TestChannel(_ context.Context, _ *auth.Identity, in service.TestChannelInput) (service.ChannelTestResult, error) {
	a.calls++
	a.test = in
	if a.result != nil {
		return *a.result, a.err
	}
	return service.ChannelTestResult{Success: true, DeliveredTo: 1}, a.err
}
func (a *alertsStub) Create(_ context.Context, _ *auth.Identity, in *service.CreateInput) (*service.AlertView, error) {
	a.calls++
	a.create = *in
	return &service.AlertView{}, a.err
}
func (a *alertsStub) Update(_ context.Context, _ *auth.Identity, _ string, in service.UpdateInput) (*service.AlertView, error) {
	a.calls++
	a.update = in
	return &service.AlertView{}, a.err
}
func (a *alertsStub) Delete(_ context.Context, _ *auth.Identity, alertID string) (*service.AlertView, error) {
	a.calls++
	view := &service.AlertView{}
	view.ID = alertID
	return view, a.err
}

func request(t *testing.T, a *alertsStub, method, path, body string, authenticated bool) *httptest.ResponseRecorder {
	t.Helper()
	mux := chi.NewRouter()
	errors := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	r := route.NewRouter(mux, &route.Hooks{WriteError: errors.Write, Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
		require.Equal(t, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth}, spec.Modes)
		require.False(t, spec.AllowNoOrg)
		return func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !authenticated {
					errors.Write(w, r, errutil.Unauthorized("Token missing"))
					return
				}
				next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &auth.Identity{})))
			})
		}
	}}, nil)
	h := New(a, a, a, nil)
	r.Route("/api/v1/alerts", h.Register)
	h.RegisterSlack(r)
	r.Route("/api/v1/workflow-integrations", func(r *route.Router) {
		r.Route("/slack", func(r *route.Router) {
			r.Mux().Get("/{id}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
		})
	})
	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, req)
	return res
}

func TestAlertRoutes(t *testing.T) {
	a := &alertsStub{}
	countPath := "/api/v1/workflow-integrations/slack/" + id + "/alert-count"
	require.Equal(t, 401, request(t, a, http.MethodGet, countPath, "", false).Code)
	require.Equal(t, 422, request(t, a, http.MethodGet, "/api/v1/workflow-integrations/slack/invalid/alert-count", "", true).Code)
	require.Zero(t, a.calls)
	res := request(t, a, http.MethodGet, countPath, "", true)
	require.Equal(t, 200, res.Code)
	require.JSONEq(t, `{"alertCount":2}`, res.Body.String())
	res = request(t, a, http.MethodGet, "/api/v1/alerts?resourceType=secret", "", true)
	require.Equal(t, 200, res.Code)
	require.JSONEq(t, `{"alerts":[]}`, res.Body.String())
	res = request(t, a, http.MethodGet, "/api/v1/alerts/"+id, "", true)
	require.Equal(t, 200, res.Code)
	var out struct{ Alert map[string]any }
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &out))
	for _, key := range []string{"description", "resourceId", "projectId", "condition", "lastRun"} {
		require.Contains(t, out.Alert, key)
		require.Nil(t, out.Alert[key])
	}
	require.NotContains(t, out.Alert, "resourceName")
	require.Equal(t, []any{}, out.Alert["channels"])
	a.err = errutil.NotFound("Alert not found")
	res = request(t, a, http.MethodGet, "/api/v1/alerts/"+id, "", true)
	require.Equal(t, 404, res.Code)
	require.Contains(t, res.Body.String(), "Alert not found")
}

func TestTestChannelValidation(t *testing.T) {
	a := &alertsStub{}
	path := "/api/v1/alerts/channels/test"
	payload := func(desc, url string) string {
		b, err := json.Marshal(map[string]any{"channelType": "webhook", "resourceType": " secret ", "projectId": "5f8d0d55b54764421b7156c4", "description": desc, "config": map[string]string{"url": url}})
		require.NoError(t, err)
		return string(b)
	}
	require.Equal(t, 422, request(t, a, http.MethodPost, path, payload(strings.Repeat("x", 1001), "example"), true).Code)
	require.Equal(t, 422, request(t, a, http.MethodPost, path, payload("", strings.Repeat("x", 8192)), true).Code)
	require.Zero(t, a.calls)
	for _, desc := range []string{"\n note \n", strings.Repeat("x", 1000)} {
		res := request(t, a, http.MethodPost, path, payload(desc, "example"), true)
		require.Equal(t, 200, res.Code, res.Body.String())
		require.JSONEq(t, `{"success":true,"deliveredTo":1}`, res.Body.String())
		require.Equal(t, desc, *a.test.Description)
		require.Equal(t, "secret", a.test.ResourceType)
		require.Equal(t, "5f8d0d55b54764421b7156c4", *a.test.ProjectID)
	}
}

func TestWriteAlertRequests(t *testing.T) {
	a := &alertsStub{}
	path := "/api/v1/alerts"
	createBody := func(desc string) string {
		raw, err := json.Marshal(map[string]any{"name": "Alert", "resourceType": " secret ", "eventType": " due ", "projectId": "5f8d0d55b54764421b7156c4", "description": desc, "channels": []map[string]string{{"name": "Ops", "channelType": "webhook"}}})
		require.NoError(t, err)
		return string(raw)
	}
	updateBody := func(desc string) string {
		raw, err := json.Marshal(map[string]string{"description": desc})
		require.NoError(t, err)
		return string(raw)
	}
	require.Equal(t, 422, request(t, a, http.MethodPost, path, createBody(strings.Repeat("x", 1001)), true).Code)
	require.Equal(t, 422, request(t, a, http.MethodPatch, path+"/"+id, updateBody(strings.Repeat("x", 1001)), true).Code)
	require.Zero(t, a.calls)
	for _, desc := range []string{"\n note \n", strings.Repeat("x", 1000)} {
		require.Equal(t, 200, request(t, a, http.MethodPost, path, createBody(desc), true).Code)
		require.Equal(t, desc, *a.create.Description)
		require.Equal(t, "5f8d0d55b54764421b7156c4", *a.create.ProjectID)
		require.Equal(t, service.Config{}, a.create.Channels[0].Config)
		require.Equal(t, 200, request(t, a, http.MethodPatch, path+"/"+id, updateBody(desc), true).Code)
		require.Equal(t, desc, **a.update.Description)
	}
	require.Equal(t, 200, request(t, a, http.MethodPatch, path+"/"+id, `{"description":null}`, true).Code)
	require.NotNil(t, a.update.Description)
	require.Nil(t, *a.update.Description)
	res := request(t, a, http.MethodDelete, path+"/"+id, "", true)
	require.Equal(t, 200, res.Code)
	require.JSONEq(t, `{"alert":{"id":"`+id+`"}}`, res.Body.String())
}

func TestTestChannelCooldownAndDeliveryFailure(t *testing.T) {
	a := &alertsStub{result: &service.ChannelTestResult{RetryAfterSeconds: 30}}
	path := "/api/v1/alerts/channels/test"
	const body = `{"resourceType":"secret","channelType":"webhook"}`
	res := request(t, a, http.MethodPost, path, body, true)
	require.Equal(t, 429, res.Code)
	require.Contains(t, res.Body.String(), "You already sent a webhook test in the last minute. Try again in 30s.")
	a.result = &service.ChannelTestResult{Error: "Delivery failed"}
	res = request(t, a, http.MethodPost, path, body, true)
	require.Equal(t, 200, res.Code)
	require.JSONEq(t, `{"success":false,"error":"Delivery failed"}`, res.Body.String())
}
