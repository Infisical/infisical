package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalstest "github.com/infisical/api/internal/domain/platform/approvals/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type allowProject struct{ reviewer string }

func (p allowProject) HasProjectRole(context.Context, *auth.Identity, string, string) (bool, error) {
	return true, nil
}
func (p allowProject) ListProjectGroupIDs(context.Context, string, string) ([]string, error) {
	return nil, nil
}

func (p allowProject) ListProjectUserIDs(context.Context, string, string) ([]string, error) {
	return []string{p.reviewer}, nil
}
func (p allowProject) AssertProjectAccess(context.Context, *auth.Identity, string) error { return nil }
func (p allowProject) CanProject(context.Context, *auth.Identity, string, string, string) (bool, error) {
	return true, nil
}
func (p allowProject) AssertOrgMember(context.Context, *auth.Identity, string) error { return nil }

type auditEvents []AuditEvent

func (a *auditEvents) Record(_ context.Context, _ *auth.Identity, event *AuditEvent) {
	*a = append(*a, *event)
}

func TestApprovalHTTP(t *testing.T) {
	ctx := t.Context()
	prefix := "/api/v1/approval-policies/"
	pam := prefix + "pam-access"
	projectID := uuid.NewString()
	requester := auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New(), AuthMode: auth.AuthModeJWT, Name: "First Last", Email: "user@example.com"}
	reviewer := requester
	reviewer.ActorID = uuid.New()
	access := allowProject{reviewer: reviewer.ActorID.String()}
	fake := approvalstest.NewFake()
	stores := fake.Stores()
	svc := service.New(ctx, slog.Default(), &service.Deps{
		Tx: pgtx.NewInMemoryRunner(stores, fake.Snapshot), Stores: stores, ProjectRoles: access, ProjectMembers: access,
		ProjectAccess: access, OrgAccess: access,
	})
	var policyID string
	svc.RegisterType(&service.Type{
		Name: "pam-access", ProjectWide: true, SupportsBreakGlass: true,
		MatchPolicy: func(ctx context.Context, _ string, _ json.RawMessage) (*models.Policy, error) {
			return stores.Policies.FindByID(ctx, policyID)
		},
		PrepareGrant: func(context.Context, *models.Request, *string) (service.GrantSpec, error) {
			return service.GrantSpec{Attributes: json.RawMessage(fmt.Sprintf(`{"accountId":%q}`, projectID))}, nil
		},
		CanBreakGlass: func(context.Context, *auth.Identity, *models.Policy, *models.Request, models.ApproverIdentity) (bool, error) {
			return true, nil
		},
		MatchesGrant: func(json.RawMessage, json.RawMessage) bool { return true },
	})
	var events auditEvents
	handler := New(svc, &events, map[string]TypeRoutes{
		"pam-access":   {AllowRequestCreation: true, RequestAuthModes: []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeOAuth}},
		"cert-request": {}, "secret-change": {AutoApprovalOnly: true},
	}, nil)
	mux := chi.NewRouter()
	ew := httpx.NewErrorWriter(slog.Default())
	router := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					actor, err := auth.IdentityFromContext(r.Context())
					require.NoError(t, err)
					for _, mode := range spec.Modes {
						if actor.AuthMode == mode {
							next.ServeHTTP(w, r)
							return
						}
					}
					ew.Write(w, r, errutil.Forbidden("Auth mode not allowed"))
				})
			}
		},
	}, nil)
	router.Route("/api/v1/approval-policies", handler.Register)
	call := func(actor *auth.Identity, method, path, body string, status int) string {
		t.Helper()
		req := httptest.NewRequestWithContext(auth.WithIdentity(ctx, actor), method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		require.Equal(t, status, res.Code, res.Body.String())
		return res.Body.String()
	}
	decodeRequest := func(body string) approvalRequest {
		t.Helper()
		var decoded struct {
			Request struct {
				ID            string               `json:"id"`
				Status        models.RequestStatus `json:"status"`
				CanReview     bool                 `json:"canReview"`
				CanBreakGlass bool                 `json:"canBreakGlass"`
				IsBreakGlass  bool                 `json:"isBreakGlass"`
			} `json:"request"`
		}
		require.NoError(t, json.Unmarshal([]byte(body), &decoded))
		return approvalRequest{ID: decoded.Request.ID, Status: decoded.Request.Status, CanReview: decoded.Request.CanReview,
			CanBreakGlass: decoded.Request.CanBreakGlass, IsBreakGlass: decoded.Request.IsBreakGlass}
	}

	query := "?scope=project&id=" + projectID
	require.JSONEq(t, `{"requests":[]}`, call(&requester, http.MethodGet, pam+"/requests"+query, "", 200))
	require.JSONEq(t, `{"grants":[]}`, call(&requester, http.MethodGet, pam+"/grants"+query, "", 200))
	matchBody := fmt.Sprintf(`{"projectId":%q,"inputs":{"accountId":%q}}`, projectID, projectID)
	require.JSONEq(t, `{"requiresApproval":false,"hasActiveGrant":false}`, call(&requester, http.MethodPost, pam+"/check-policy-match", matchBody, 200))
	policyBody := fmt.Sprintf(`{"scope":"project","scopeId":%q,"name":"Policy","enforcementLevel":"soft","bypassers":[{"type":"user","id":%q}],"steps":[{"requiredApprovals":1,"approvers":[{"type":"user","id":%q}]}]}`,
		projectID, reviewer.ActorID, reviewer.ActorID)
	var created policyRes
	body := call(&requester, http.MethodPost, pam, policyBody, 200)
	require.NoError(t, json.Unmarshal([]byte(body), &created))
	policyID = created.Policy.ID
	require.NotEmpty(t, policyID)
	require.Contains(t, call(&requester, http.MethodGet, pam+query, "", 200), policyID)
	require.Contains(t, call(&requester, http.MethodGet, pam+"/"+policyID, "", 200), "Policy")
	require.Contains(t, call(&requester, http.MethodPatch, pam+"/"+policyID, `{"name":"Updated"}`, 200), "Updated")
	require.JSONEq(t, `{"requiresApproval":true,"hasActiveGrant":false}`, call(&requester, http.MethodPost, pam+"/check-policy-match", matchBody, 200))

	createBody := fmt.Sprintf(`{"scope":"project","scopeId":%q,"requestData":{"accountId":%q,"folderId":%q,"duration":"5m","extra":true}}`, projectID, projectID, projectID)
	create := func() approvalRequest {
		t.Helper()
		body := call(&requester, http.MethodPost, pam+"/requests", createBody, 200)
		require.Contains(t, body, `"requestData":{"version":1,"requestData":`)
		require.NotContains(t, body, `"extra"`)
		require.Contains(t, body, `"autoApproval":null`)
		return decodeRequest(body)
	}
	call(&requester, http.MethodPost, prefix+"cert-request/requests", "{}", 404)
	call(&requester, http.MethodPost, prefix+"secret-change/check-policy-match", matchBody, 404)
	call(&requester, http.MethodGet, prefix+"unknown/requests"+query, "", 404)
	call(&requester, http.MethodGet, prefix+"secret-change/grants"+query, "", 404)
	call(&requester, http.MethodPost, pam+"/requests", "{}", 422)

	pending := create()
	require.Equal(t, models.RequestStatusPending, pending.Status)
	path := pam + "/requests/" + pending.ID
	require.Contains(t, call(&requester, http.MethodGet, pam+"/requests"+query, "", 200), pending.ID)
	require.True(t, decodeRequest(call(&reviewer, http.MethodGet, path, "", 200)).CanReview)
	machine := reviewer
	machine.AuthMode = auth.AuthModeIdentityAccessToken
	auditCount := len(events)
	call(&machine, http.MethodPost, path+"/approve", `{}`, 403)
	call(&reviewer, http.MethodPost, path+"/approve", `{"comment":"\u0000"}`, 422)
	require.Len(t, events, auditCount)
	require.Equal(t, models.RequestStatusPending, decodeRequest(call(&requester, http.MethodGet, path, "", 200)).Status)
	oauth := reviewer
	oauth.AuthMode = auth.AuthModeOAuth
	require.Equal(t, models.RequestStatusApproved, decodeRequest(call(&oauth, http.MethodPost, path+"/approve", `{"comment":"approved"}`, 200)).Status)
	grantList := call(&requester, http.MethodGet, pam+"/grants"+query, "", 200)
	var grants struct {
		Grants []struct {
			ID string `json:"id"`
		} `json:"grants"`
	}
	require.NoError(t, json.Unmarshal([]byte(grantList), &grants))
	require.Len(t, grants.Grants, 1)
	grantPath := pam + "/grants/" + grants.Grants[0].ID
	require.Contains(t, call(&requester, http.MethodGet, grantPath, "", 200), `"status":"active"`)
	require.JSONEq(t, `{"requiresApproval":false,"hasActiveGrant":true}`, call(&requester, http.MethodPost, pam+"/check-policy-match", matchBody, 200))
	require.Contains(t, call(&reviewer, http.MethodPost, grantPath+"/revoke", `{"revocationReason":"finished"}`, 200), `"status":"revoked"`)
	require.Equal(t, AuditGrantRevoke, events[len(events)-1].Action)
	require.Equal(t, models.RequestStatusRejected, decodeRequest(call(&reviewer, http.MethodPost, pam+"/requests/"+create().ID+"/reject", "{}", 200)).Status)
	breakGlass := create()
	require.Equal(t, models.RequestStatusPending, breakGlass.Status)
	broken := decodeRequest(call(&requester, http.MethodPost, pam+"/requests/"+breakGlass.ID+"/break-glass", `{"bypassReason":"Production emergency"}`, 200))
	require.True(t, broken.IsBreakGlass)
	require.Equal(t, models.RequestStatusApproved, broken.Status)
	require.Equal(t, models.RequestStatusCancelled, decodeRequest(call(&requester, http.MethodPost, pam+"/requests/"+create().ID+"/cancel", "", 200)).Status)
	require.JSONEq(t, fmt.Sprintf(`{"policyId":%q}`, policyID), call(&requester, http.MethodDelete, pam+"/"+policyID, "", 200))

	require.JSONEq(t, `{"apps":[],"fieldApps":[],"requesterApps":[],"ai":{"model":null,"contextApps":[],"contextConnections":[]},"connections":[]}`,
		call(&requester, http.MethodGet, pam+"/auto-approval/catalog"+query, "", 200))
	require.Contains(t, call(&requester, http.MethodGet, pam+"/auto-approval/catalog?scope=pam-folder&id=folder", "", 422), "Invalid pam-folder ID")
	call(&requester, http.MethodGet, pam+"/auto-approval/catalog?scope=org&id="+projectID, "", 422)
	call(&requester, http.MethodGet, prefix+"cert-request/auto-approval/catalog"+query, "", 404)
	call(&requester, http.MethodGet, prefix+"secret-change/auto-approval/catalog"+query, "", 501)
	options := pam + "/auto-approval/options" + query + "&connectionId=" + uuid.NewString() + "&subject=issue&constraint=status-is"
	call(&requester, http.MethodGet, options, "", 501)
	require.Contains(t, call(&requester, http.MethodGet, options+"&selected=nope", "", 422), "selected must be a JSON array")
	require.Contains(t, call(&requester, http.MethodGet, options+`&siblings=%5B%5D`, "", 422), "siblings must map each constraint to a list of values")
	call(&requester, http.MethodGet, pam+"/auto-approval/options"+query+"&subject=issue&constraint=status-is", "", 422)
}
