package handler_test

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/reminder/handler"
	"github.com/infisical/api/internal/domain/platform/reminder/models"
	"github.com/infisical/api/internal/domain/platform/reminder/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type fake struct {
	result  *service.Result
	events  []audit.EventType
	input   service.Input
	refused bool
}

func (f *fake) Create(_ context.Context, _ *auth.Identity, _ string, in service.Input) error {
	if f.refused {
		return errutil.Forbidden("denied")
	}
	f.input = in
	return nil
}
func (f *fake) Get(context.Context, *auth.Identity, string) (*service.Result, error) {
	return f.result, nil
}
func (f *fake) Delete(context.Context, *auth.Identity, string) error { return nil }
func (f *fake) Audit(_ context.Context, _ *auth.Identity, event audit.EventType, _ map[string]any) {
	f.events = append(f.events, event)
}
func (f *fake) Created(context.Context, *auth.Identity, map[string]any) {}

func TestRoutes(t *testing.T) {
	mux := chi.NewRouter()
	writer := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: writer.Write,
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			require.False(t, spec.AllowNoOrg)
			require.ElementsMatch(t, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeOAuth}, spec.Modes)
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Header.Get("Authorization") == "" {
						writer.Write(w, r, errutil.Unauthorized("Token missing"))
						return
					}
					mode := auth.AuthMode(r.Header.Get("Authorization"))
					if !slices.Contains(spec.Modes, mode) {
						writer.Write(w, r, errutil.Forbidden("Auth mode not allowed"))
						return
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &auth.Identity{AuthMode: mode, OrgID: uuid.New()})))
				})
			}
		},
	}, nil)
	f := &fake{}
	const base = "/api/v1/reminders/secrets"
	r.Route(base, handler.New(f, f).Register)
	id := uuid.NewString()
	invoke := func(method, id, body string, mode auth.AuthMode) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(t.Context(), method, base+"/"+id, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", string(mode))
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		return res
	}
	res := invoke(http.MethodGet, id, "", "")
	require.Equal(t, 401, res.Code)
	res = invoke(http.MethodGet, id, "", auth.AuthModeIdentityAccessToken)
	require.Equal(t, 403, res.Code)
	res = invoke(http.MethodGet, "invalid", "", auth.AuthModeJWT)
	require.Equal(t, 422, res.Code)
	res = invoke(http.MethodPost, id, `{}`, auth.AuthModeJWT)
	require.Equal(t, 422, res.Code)
	res = invoke(http.MethodPost, id, `{"repeatDays":2,"channels":[]}`, auth.AuthModeJWT)
	require.Equal(t, 422, res.Code)
	require.Empty(t, f.events)
	res = invoke(http.MethodGet, id, "", auth.AuthModeOAuth)
	require.Equal(t, 200, res.Code)
	require.JSONEq(t, `{"reminder":null}`, res.Body.String())
	f.refused = true
	res = invoke(http.MethodPost, id, `{"repeatDays":2}`, auth.AuthModeJWT)
	require.Equal(t, 403, res.Code)
	require.Len(t, f.events, 1)
	f.refused = false
	res = invoke(http.MethodPost, id, `{"repeatDays":2,"message":" Rotate "}`, auth.AuthModeJWT)
	require.Equal(t, 200, res.Code, res.Body.String())
	require.JSONEq(t, `{"message":"Successfully created reminder"}`, res.Body.String())
	require.Equal(t, "Rotate", *f.input.Schedule.Message)
	stamp := time.Date(2026, 10, 7, 0, 0, 0, 0, time.UTC)
	f.result = &service.Result{Reminder: models.RestoreReminder(models.Record{ID: id, SecretID: &id, NextReminderDate: stamp, CreatedAt: stamp, UpdatedAt: stamp}), Recipients: []string{}}
	res = invoke(http.MethodGet, id, "", auth.AuthModeJWT)
	require.Equal(t, 200, res.Code)
	require.JSONEq(t, `{"reminder":{"id":"`+id+`","secretId":"`+id+`","message":null,"repeatDays":null,"nextReminderDate":"2026-10-07T00:00:00.000Z","fromDate":null,"createdAt":"2026-10-07T00:00:00.000Z","updatedAt":"2026-10-07T00:00:00.000Z","recipients":[]}}`, res.Body.String())
	res = invoke(http.MethodDelete, id, "", auth.AuthModeJWT)
	require.Equal(t, 200, res.Code)
	require.JSONEq(t, `{"message":"Successfully deleted reminder"}`, res.Body.String())
	require.Equal(t, []audit.EventType{audit.EventTypeGetSecretReminder, audit.EventTypeCreateSecretReminder, audit.EventTypeGetSecretReminder, audit.EventTypeDeleteSecretReminder}, f.events)
}
