package handler

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalstest "github.com/infisical/api/internal/domain/platform/approvals/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestDelegatedApprovalHTTP(t *testing.T) {
	fake := approvalstest.NewFake()
	stores := fake.Stores()
	svc := service.New(t.Context(), slog.Default(), &service.Deps{Tx: pgtx.NewInMemoryRunner(stores, fake.Snapshot), Stores: stores})
	mux := chi.NewRouter()
	ew := httpx.NewErrorWriter(slog.Default())
	router := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler { return next }
		},
	}, nil)
	router.Route("/api/v1/delegated-approvals", New(svc, nil, nil, nil).RegisterDelegated)

	call := func(method, path, body string, headers map[string]string, status int) string {
		t.Helper()
		actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New(), AuthMode: auth.AuthModeJWT}
		req := httptest.NewRequestWithContext(auth.WithIdentity(t.Context(), actor), method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		require.Equal(t, status, res.Code, res.Body.String())
		return res.Body.String()
	}

	require.JSONEq(t, `{"delegatedApprovalOptions":[{"name":"ServiceNow","type":"servicenow","connection":"servicenow"}]}`,
		call(http.MethodGet, "/api/v1/delegated-approvals/options", "", nil, 200))

	callback := "/api/v1/delegated-approvals/callback"
	token := map[string]string{"Infisical-Approval-Token": service.DelegatedCallbackTokenPrefix + "abc"}
	for _, body := range []string{
		`{}`,
		`{"version":2,"event":"secrets_management.access_request","details":{"externalId":"x"}}`,
		`{"version":1,"event":"other","details":{"externalId":"x"}}`,
		`{"version":1,"event":"secrets_management.access_request","details":{"externalId":"   "}}`,
		`{"version":1,"event":"secrets_management.access_request","details":{"externalId":"` + strings.Repeat("x", 256) + `"}}`,
	} {
		require.Contains(t, call(http.MethodPost, callback, body, token, 422), `"ValidationFailure"`)
	}
	long := map[string]string{"Infisical-Approval-Token": strings.Repeat("t", 257)}
	require.Contains(t, call(http.MethodPost, callback, `{"version":1,"event":"secrets_management.access_request","details":{"externalId":"x"}}`, long, 422), `"ValidationFailure"`)

	rejected := call(http.MethodPost, callback, `{"version":1,"event":"secrets_management.access_request","details":{"externalId":"unknown"}}`, token, 403)
	require.Contains(t, rejected, `"message":"Callback rejected."`)
	require.Contains(t, rejected, `"error":"PermissionDeniedError"`)
}
