package handler_test

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/handler"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	workflowtest "github.com/infisical/api/internal/domain/platform/workflowintegration/testing"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type recordTeamsAudit func(audit.EventType, any)

func (f recordTeamsAudit) RecordTeamsEvent(_ context.Context, _ *auth.Identity, event audit.EventType, metadata any) {
	f(event, metadata)
}

func TestTeamsRoutesAuthValidationAndResponse(t *testing.T) {
	logger := slog.New(slog.DiscardHandler)
	store := workflowtest.NewFake()
	org := uuid.New()
	item := models.NewMicrosoftTeams(org.String(), "teams", nil, uuid.NewString())
	item.MarkInstalled()
	require.NoError(t, store.Create(t.Context(), item))
	deny := false
	s := service.NewMicrosoftTeams(logger, &service.TeamsDeps{
		Store: store,
		Permission: listPermission(func(_ *auth.Identity, action service.SettingsAction, orgID string) error {
			if action == service.SettingsCreate && orgID == "" {
				return nil
			}
			require.Equal(t, service.SettingsRead, action)
			require.Equal(t, org.String(), orgID)
			if deny {
				return errutil.PermissionDenied("read", "settings", nil)
			}
			return nil
		}),
	})
	const prefix = "/api/v1/workflow-integrations/microsoft-teams"
	mux := chi.NewRouter()
	errs := httpx.NewErrorWriter(logger)
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: errs.Write,
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					raw := r.Header.Get("Authorization")
					if raw == "" {
						errs.Write(w, r, errutil.Unauthorized("Token missing"))
						return
					}
					if raw == "oauth" && !slices.Contains(spec.Modes, auth.AuthModeOAuth) {
						errs.Write(w, r, errutil.Forbidden("Auth mode not allowed"))
						return
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &auth.Identity{OrgID: org})))
				})
			}
		},
	}, nil)
	var events []audit.EventType
	r.Route(prefix, handler.NewMicrosoftTeams(s, recordTeamsAudit(func(event audit.EventType, _ any) {
		events = append(events, event)
	})).Register)
	installation, err := item.MicrosoftTeamsInstallation()
	require.NoError(t, err)
	expected := `{"id":"` + item.ID() + `","slug":"teams","description":null,"integration":"microsoft-teams","tenantId":"` + installation.TenantID + `","status":"installed"}`
	for _, path := range []string{"/", "/" + item.ID()} {
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, prefix+path, nil)
		req.Header.Set("Authorization", "oauth")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		if path == "/" {
			require.JSONEq(t, "["+expected+"]", rec.Body.String())
		} else {
			require.JSONEq(t, expected, rec.Body.String())
		}
	}
	require.Equal(t, []audit.EventType{audit.EventTypeMicrosoftTeamsWorkflowIntegrationList, audit.EventTypeMicrosoftTeamsWorkflowIntegrationGet}, events)
	deny = true
	for _, test := range []struct {
		method, path, token, body, expected string
		status                              int
	}{
		{"GET", "/client-id", "", "", "Token missing", 401},
		{"GET", "/", "", "", "Token missing", 401},
		{"POST", "/", "oauth", "{}", "Auth mode not allowed", 403},
		{"POST", "/", "jwt", "{}", "ValidationFailure", 422},
		{"POST", "/bad/installation-status", "jwt", "", "ValidationFailure", 422},
		{"GET", "/" + uuid.NewString(), "oauth", "", "Microsoft Teams integration not found.", 404},
		{"GET", "/" + item.ID(), "oauth", "", "PermissionDenied", 403},
		{"PATCH", "/" + item.ID(), "oauth", "{}", "Auth mode not allowed", 403},
		{"PATCH", "/bad", "jwt", "{}", "ValidationFailure", 422},
		{"DELETE", "/bad", "jwt", "", "ValidationFailure", 422},
		{"GET", "/bad/teams", "oauth", "", "ValidationFailure", 422},
		{"POST", "/message-endpoint", "", "{bad", "Body is not valid JSON", 400},
	} {
		t.Run(test.method+test.path+test.token+test.expected, func(t *testing.T) {
			req := httptest.NewRequestWithContext(t.Context(), test.method, prefix+test.path, strings.NewReader(test.body))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", test.token)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			require.Equal(t, test.status, rec.Code, rec.Body.String())
			require.Contains(t, rec.Body.String(), test.expected)
		})
	}
}
