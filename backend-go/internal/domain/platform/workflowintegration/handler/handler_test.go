package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/handler"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	workflowintegrationtest "github.com/infisical/api/internal/domain/platform/workflowintegration/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const listPath = "/api/v1/workflow-integrations"

type listPermission func(*auth.Identity, service.SettingsAction, string) error

func (p listPermission) AssertSettings(_ context.Context, actor *auth.Identity, action service.SettingsAction, orgID string) error {
	return p(actor, action, orgID)
}

type listStore struct {
	*workflowintegrationtest.Fake
	listErr error
	calls   int
}

func (s *listStore) ListByOrg(ctx context.Context, orgID string, filter store.Filter) ([]*models.WorkflowIntegration, error) {
	s.calls++
	if s.listErr != nil {
		return nil, s.listErr
	}
	return s.Fake.ListByOrg(ctx, orgID, filter)
}

func listIntegrations(t *testing.T, identity *auth.Identity, integrations store.Store, permission listPermission) *httptest.ResponseRecorder {
	t.Helper()
	mux := chi.NewRouter()
	errors := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: errors.Write,
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			if spec.AllowNoOrg {
				t.Error("the list route must require an organization")
			}
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch {
					case identity == nil:
						errors.Write(w, r, errutil.Unauthorized("Token missing"))
					case !slices.Contains(spec.Modes, identity.AuthMode):
						errors.Write(w, r, errutil.Forbidden("Auth mode not allowed"))
					default:
						next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), identity)))
					}
				})
			}
		},
	}, nil)
	svc := service.New(&service.Deps{Store: integrations, Permission: permission})
	r.Route(listPath, handler.New(svc).Register)
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, httptest.NewRequestWithContext(t.Context(), http.MethodGet, listPath, nil))
	return res
}

func TestListWorkflowIntegrations_AllowedModesAndResponse(t *testing.T) {
	orgID := uuid.New()
	integrations := workflowintegrationtest.NewFake()
	slack := models.NewSlack(orgID.String(), "alerts", new("Slack alerts"), models.SlackInstallation{TeamID: "T1"})
	teams := models.NewMicrosoftTeams(orgID.String(), "ops", nil, "tenant-1")
	otherOrg := models.NewMicrosoftTeams(uuid.NewString(), "other", nil, "tenant-2")
	for _, integration := range []*models.WorkflowIntegration{slack, teams, otherOrg} {
		if err := integrations.Create(t.Context(), integration); err != nil {
			t.Fatal(err)
		}
	}
	want := []map[string]any{
		{"id": slack.ID(), "description": "Slack alerts", "slug": "alerts", "integration": "slack", "status": "installed"},
		{"id": teams.ID(), "description": nil, "slug": "ops", "integration": "microsoft-teams", "status": "pending"},
	}
	for _, mode := range []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth} {
		t.Run(string(mode), func(t *testing.T) {
			identity := &auth.Identity{AuthMode: mode, OrgID: orgID}
			permissionCalls := 0
			res := listIntegrations(t, identity, integrations, func(actor *auth.Identity, action service.SettingsAction, org string) error {
				permissionCalls++
				if actor != identity || action != service.SettingsRead || org != "" {
					t.Error("expected a Settings read check for the caller's organization")
				}
				return nil
			})
			if permissionCalls != 1 {
				t.Errorf("permission calls = %d, want 1", permissionCalls)
			}
			if res.Code != http.StatusOK {
				t.Fatalf("status = %d, body = %s", res.Code, res.Body)
			}
			var got []map[string]any
			if err := json.Unmarshal(res.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("response = %v, want %v", got, want)
			}
		})
	}
}

func TestListWorkflowIntegrations_EmptyArray(t *testing.T) {
	identity := &auth.Identity{AuthMode: auth.AuthModeJWT, OrgID: uuid.New()}
	res := listIntegrations(t, identity, workflowintegrationtest.NewFake(),
		func(*auth.Identity, service.SettingsAction, string) error { return nil })
	var got []json.RawMessage
	if err := json.Unmarshal(res.Body.Bytes(), &got); err != nil || res.Code != http.StatusOK || got == nil || len(got) != 0 {
		t.Fatalf("status = %d, body = %s; want 200 and []", res.Code, res.Body)
	}
}

type listError struct {
	StatusCode int    `json:"statusCode"`
	Error      string `json:"error"`
	Message    string `json:"message"`
}

func TestListWorkflowIntegrations_Rejections(t *testing.T) {
	orgID := uuid.New()
	jwt := &auth.Identity{AuthMode: auth.AuthModeJWT, OrgID: orgID}
	for _, tc := range []struct {
		name                                string
		identity                            *auth.Identity
		permissionErr, storeErr             error
		want                                listError
		wantPermissionCalls, wantStoreCalls int
	}{
		{
			name: "no credentials",
			want: listError{http.StatusUnauthorized, "UnauthorizedError", "Token missing"},
		},
		{
			name:     "unsupported auth mode",
			identity: &auth.Identity{AuthMode: auth.AuthModeServiceToken, OrgID: orgID},
			want:     listError{http.StatusForbidden, "ForbiddenError", "Auth mode not allowed"},
		},
		{
			name: "permission denied", identity: jwt,
			permissionErr:       errutil.Forbidden("Settings read denied"),
			want:                listError{http.StatusForbidden, "ForbiddenError", "Settings read denied"},
			wantPermissionCalls: 1,
		},
		{
			name: "database error", identity: jwt,
			storeErr:            errutil.DatabaseErr("Failed to query workflow integrations"),
			want:                listError{http.StatusInternalServerError, "DatabaseError", "Something went wrong"},
			wantPermissionCalls: 1, wantStoreCalls: 1,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			integrations := &listStore{Fake: workflowintegrationtest.NewFake(), listErr: tc.storeErr}
			permissionCalls := 0
			res := listIntegrations(t, tc.identity, integrations, func(*auth.Identity, service.SettingsAction, string) error {
				permissionCalls++
				return tc.permissionErr
			})
			var got listError
			if err := json.Unmarshal(res.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if res.Code != tc.want.StatusCode || got != tc.want {
				t.Errorf("status = %d, body = %+v; want %+v", res.Code, got, tc.want)
			}
			if permissionCalls != tc.wantPermissionCalls || integrations.calls != tc.wantStoreCalls {
				t.Errorf("permission/store calls = %d/%d, want %d/%d", permissionCalls, integrations.calls, tc.wantPermissionCalls, tc.wantStoreCalls)
			}
		})
	}
}
