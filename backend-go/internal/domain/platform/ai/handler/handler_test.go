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
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/ai/models"
	"github.com/infisical/api/internal/domain/platform/ai/service"
	aitest "github.com/infisical/api/internal/domain/platform/ai/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type auditStub struct{ recorded []*models.OrgAiConfig }

func (a *auditStub) RecordUpdate(_ context.Context, _ *auth.Identity, config *models.OrgAiConfig) error {
	a.recorded = append(a.recorded, config)
	return nil
}

func TestPutOrganizationAIConfig(t *testing.T) {
	const id = "22222222-2222-4222-8222-222222222222"
	const model = "claude-sonnet-4"
	for _, tc := range []struct {
		name, body, wantJSON, issuePath, issueMessage string
		status                                        int
		noAuth                                        bool
	}{
		{name: "sets model", body: `{"connectionId":"` + id + `","model":"  ` + model + ` "}`, status: 200,
			wantJSON: `{"aiConfig":{"connectionId":"` + id + `","connectionName":"Anthropic","model":"` + model + `"}}`},
		{name: "turns AI off", body: `{"connectionId":null,"model":null}`, status: 200, wantJSON: `{"aiConfig":null}`},
		{name: "auth required before validation", body: `{}`, status: 401, noAuth: true},
		{name: "missing connection field", body: `{"model":null}`, status: 422, issuePath: "connectionId", issueMessage: "Required"},
		{name: "missing model field", body: `{"connectionId":null}`, status: 422, issuePath: "model", issueMessage: "Required"},
		{name: "invalid UUID", body: `{"connectionId":"bad-id","model":"claude"}`, status: 422, issuePath: "connectionId", issueMessage: "Invalid uuid"},
		{name: "connection needs model", body: `{"connectionId":"` + id + `","model":null}`, status: 422, issuePath: "model", issueMessage: "Choose a model for the AI connection"},
		{name: "model must be a string", body: `{"connectionId":null,"model":3}`, status: 422, issuePath: "model", issueMessage: "Expected string, received number"},
		{name: "blank model", body: `{"connectionId":null,"model":"  "}`, status: 422, issuePath: "model", issueMessage: "String must contain at least 1 character(s)"},
		{name: "overlong model", body: `{"connectionId":null,"model":"` + strings.Repeat("x", 129) + `"}`, status: 422, issuePath: "model", issueMessage: "String must contain at most 128 character(s)"},
		{name: "invalid model characters", body: `{"connectionId":null,"model":"claude/sonnet"}`, status: 422, issuePath: "model", issueMessage: "Model IDs can only contain letters, numbers and . _ : @ -"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			actor := &auth.Identity{OrgID: uuid.MustParse("11111111-1111-4111-8111-111111111111")}
			orgs, audit := &aitest.Organizations{}, &auditStub{}
			client := &aitest.ModelClient{Models: []string{model}}
			permission := &aitest.Permission{}
			svc := service.NewOrgAiConfig(&service.Deps{
				Permission: permission, Organizations: orgs, ModelClient: client,
				Connections: &aitest.Connections{ByID: map[string]*models.Connection{
					id: {ID: id, Name: "Anthropic", OrgID: actor.OrgID.String(), App: models.AnthropicApp},
				}},
			})
			mux := chi.NewRouter()
			writer := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
			router := route.NewRouter(mux, &route.Hooks{WriteError: writer.Write, Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
				require.Equal(t, []auth.AuthMode{auth.AuthModeJWT}, spec.Modes)
				require.False(t, spec.AllowNoOrg)
				return func(next http.Handler) http.Handler {
					return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Authorization") == "" {
							writer.Write(w, r, errutil.Unauthorized("Token missing"))
							return
						}
						next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), actor)))
					})
				}
			}}, nil)
			router.Route("/api/v1/organization", New(svc, audit).Register)
			req := httptest.NewRequest(http.MethodPut, "/api/v1/organization/ai-config", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			if !tc.noAuth {
				req.Header.Set("Authorization", "Bearer test")
			}
			res := httptest.NewRecorder()
			mux.ServeHTTP(res, req)
			require.Equal(t, tc.status, res.Code, res.Body.String())
			if tc.status == 200 {
				require.JSONEq(t, tc.wantJSON, res.Body.String())
				require.Equal(t, 1, orgs.Updates)
				require.Len(t, audit.recorded, 1)
				return
			}
			require.Empty(t, permission.Checks)
			require.Zero(t, client.Lists)
			require.Zero(t, orgs.Updates)
			require.Empty(t, audit.recorded)
			if tc.status == 422 {
				var failure struct {
					Error      string          `json:"error"`
					StatusCode int             `json:"statusCode"`
					Message    []errutil.Issue `json:"message"`
				}
				require.NoError(t, json.Unmarshal(res.Body.Bytes(), &failure))
				require.Equal(t, "ValidationFailure", failure.Error)
				require.Equal(t, 422, failure.StatusCode)
				require.Len(t, failure.Message, 1)
				require.NotEmpty(t, failure.Message[0].Code)
				require.Equal(t, []any{tc.issuePath}, failure.Message[0].Path)
				require.Equal(t, tc.issueMessage, failure.Message[0].Message)
			}
		})
	}
}
