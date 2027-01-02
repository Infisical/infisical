package handler

import (
	"context"
	"net/http"
	"strings"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type GitHubAppsHandler struct {
	svc   *service.GitHubAppsService
	audit AuditLog
}

func NewGitHubAppsHandler(svc *service.GitHubAppsService, audit AuditLog) *GitHubAppsHandler {
	return &GitHubAppsHandler{svc: svc, audit: audit}
}

type manifestInitiateReq struct {
	Body struct {
		Name          *string                    `json:"name"`
		InstanceType  *models.GitHubInstanceType `json:"instanceType,omitempty" enum:"cloud,server" default:"cloud"`
		GitHubOrg     string                     `json:"githubOrg,omitempty"`
		GitHubHost    string                     `json:"githubHost,omitempty"`
		InstallState  *string                    `json:"installState"`
		ProjectID     string                     `json:"projectId,omitempty"`
		GatewayID     *uuid.UUID                 `json:"gatewayId,omitempty"`
		GatewayPoolID *uuid.UUID                 `json:"gatewayPoolId,omitempty"`
	}
}

type manifestInitiateRes struct {
	State     string         `json:"state"`
	Manifest  map[string]any `json:"manifest"`
	ActionURL string         `json:"githubActionUrl"`
}

type manifestCallbackReq struct {
	Code  *string `query:"code"`
	State *string `query:"state"`
}

type manifestRedirect struct{ location string }

func (r *manifestRedirect) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Location", r.location)
	w.WriteHeader(http.StatusFound)
	return nil
}

type gitHubAppJSON struct {
	ID           *uuid.UUID                 `json:"id"`
	OrgID        uuid.UUID                  `json:"orgId"`
	ProjectID    *string                    `json:"projectId"`
	Name         string                     `json:"name"`
	AppID        string                     `json:"appId"`
	Slug         string                     `json:"slug"`
	ClientID     *string                    `json:"clientId"`
	Owner        *string                    `json:"owner"`
	Host         *string                    `json:"host"`
	InstanceType *models.GitHubInstanceType `json:"instanceType"`
	Count        int                        `json:"connectionCount"`
	CreatedAt    *string                    `json:"createdAt"`
	UpdatedAt    *string                    `json:"updatedAt"`
}

type gitHubAppsListReq struct {
	ProjectID string `query:"projectId"`
}

type gitHubAppsListRes struct {
	Apps []gitHubAppJSON `json:"gitHubApps"`
}

type gitHubAppDeleteReq struct {
	ID uuid.UUID `path:"id"`
}

type gitHubAppDeleteRes struct {
	App gitHubAppJSON `json:"gitHubApp"`
}

func (h *GitHubAppsHandler) Register(r *route.Router) {
	const path = "/api/v1/github-apps"
	userAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	route.Register(r, route.Route[manifestInitiateReq, manifestInitiateRes]{
		Method: http.MethodPost, Path: path + "/manifest/initiate", Auth: userAuth, RateLimit: route.WriteLimit, Handler: h.initiate,
	})
	route.Register(r, route.Route[manifestCallbackReq, manifestRedirect]{
		Method: http.MethodGet, Path: path + "/manifest/callback", Status: http.StatusFound, RateLimit: route.WriteLimit, Handler: h.callback,
	})
	list := route.Route[gitHubAppsListReq, gitHubAppsListRes]{
		Method: http.MethodGet, Path: path, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth), Handler: h.list,
	}
	route.Register(r, list)
	list.Path += "/"
	list.Hidden = true
	route.Register(r, list)
	route.Register(r, route.Route[gitHubAppDeleteReq, gitHubAppDeleteRes]{
		Method: http.MethodDelete, Path: path + "/{id}", Auth: userAuth, RateLimit: route.WriteLimit, Handler: h.delete,
	})
}

func (h *GitHubAppsHandler) initiate(ctx context.Context, req *manifestInitiateReq) (*manifestInitiateRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	var issues []errutil.Issue
	name := githubRequiredString(&issues, req.Body.Name, "name")
	if len(utf16.Encode([]rune(name))) > 64 {
		issues = append(issues, errutil.Issue{Code: "too_big", Maximum: new(64), Type: "string", Inclusive: new(true), Exact: new(false),
			Message: "String must contain at most 64 character(s)", Path: []any{"name"}})
	}
	installState := githubRequiredString(&issues, req.Body.InstallState, "installState")
	if len(issues) != 0 {
		return nil, &errutil.ValidationError{Issues: issues}
	}
	instance := models.GitHubCloud
	if req.Body.InstanceType != nil {
		instance = *req.Body.InstanceType
	}
	if instance != models.GitHubCloud && instance != models.GitHubServer {
		return nil, errutil.Invalid("Invalid enum value. Expected 'cloud' | 'server', received "+string(instance), "instanceType")
	}
	if req.Body.GatewayID != nil && req.Body.GatewayPoolID != nil {
		return nil, errutil.Invalid("Cannot specify both a gateway and a gateway pool", "gatewayPoolId")
	}
	out, err := h.svc.Initiate(ctx, actor, &models.GitHubManifestRecord{
		Scope: models.Scope{ProjectID: strings.TrimSpace(req.Body.ProjectID)}, Name: name, InstallState: installState, InstanceType: instance,
		GitHubOrg: strings.TrimSpace(req.Body.GitHubOrg), GitHubHost: strings.TrimSpace(req.Body.GitHubHost),
		GatewayID: req.Body.GatewayID, GatewayPoolID: req.Body.GatewayPoolID,
	})
	if err != nil {
		return nil, err
	}
	return &manifestInitiateRes{State: out.State, Manifest: out.Manifest, ActionURL: out.ActionURL}, nil
}

func (h *GitHubAppsHandler) callback(ctx context.Context, req *manifestCallbackReq) (*manifestRedirect, error) {
	var issues []errutil.Issue
	code := githubRequiredString(&issues, req.Code, "code")
	state := githubRequiredString(&issues, req.State, "state")
	if len(issues) != 0 {
		return nil, &errutil.ValidationError{Issues: issues}
	}
	out, err := h.svc.Callback(ctx, code, state)
	if err != nil {
		return nil, err
	}
	app := toGitHubAppJSON(&out.App)
	actor := out.Actor
	actor.IPAddress = reqctx.ClientIP(ctx)
	actor.UserAgent = route.Request(ctx).UserAgent()
	actor.UserAgentType = auditlog.GetUserAgentType(actor.UserAgent)
	if err := recordAppConnectionAudit(ctx, h.audit, actor, out.App.Scope.ProjectID, auditlog.EventTypeCreateGithubApp, map[string]any{
		"gitHubAppId": app.ID, "name": app.Name, "appId": app.AppID, "slug": app.Slug, "owner": app.Owner,
		"host": app.Host, "instanceType": app.InstanceType, "projectId": app.ProjectID,
	}); err != nil {
		return nil, err
	}
	return &manifestRedirect{location: out.Redirect}, nil
}

func githubRequiredString(issues *[]errutil.Issue, value *string, field string) string {
	if value == nil {
		*issues = append(*issues, errutil.Issue{Code: "invalid_type", Expected: "string", Received: "undefined",
			Path: []any{field}, Message: "Required"})
		return ""
	}
	text := strings.TrimSpace(*value)
	if text == "" {
		*issues = append(*issues, errutil.Issue{Code: "too_small", Minimum: new(1), Type: "string", Inclusive: new(true), Exact: new(false),
			Path: []any{field}, Message: "String must contain at least 1 character(s)"})
	}
	return text
}

func (h *GitHubAppsHandler) list(ctx context.Context, req *gitHubAppsListReq) (*gitHubAppsListRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	apps, err := h.svc.List(ctx, actor, strings.TrimSpace(req.ProjectID))
	if err != nil {
		return nil, err
	}
	out := make([]gitHubAppJSON, 0, len(apps))
	for i := range apps {
		out = append(out, toGitHubAppJSON(&apps[i]))
	}
	return &gitHubAppsListRes{Apps: out}, nil
}

func (h *GitHubAppsHandler) delete(ctx context.Context, req *gitHubAppDeleteReq) (*gitHubAppDeleteRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	out, err := h.svc.Delete(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	app := toGitHubAppJSON(out)
	if err := recordAppConnectionAudit(ctx, h.audit, actor, out.Scope.ProjectID, auditlog.EventTypeDeleteGithubApp, map[string]any{
		"gitHubAppId": req.ID, "name": app.Name, "appId": app.AppID, "slug": app.Slug, "projectId": app.ProjectID,
	}); err != nil {
		return nil, err
	}
	return &gitHubAppDeleteRes{App: app}, nil
}

func toGitHubAppJSON(s *service.GitHubAppSummary) gitHubAppJSON {
	out := gitHubAppJSON{ID: s.ID, OrgID: s.Scope.OrgID, Name: s.Name, AppID: s.AppID, Slug: s.Slug, ClientID: s.ClientID,
		Owner: s.Owner, Host: s.Host, InstanceType: s.InstanceType, Count: s.Count}
	if s.Scope.ProjectID != "" {
		out.ProjectID = &s.Scope.ProjectID
	}
	if s.CreatedAt != nil {
		out.CreatedAt = new(s.CreatedAt.UTC().Format("2006-01-02T15:04:05.000Z"))
	}
	if s.UpdatedAt != nil {
		out.UpdatedAt = new(s.UpdatedAt.UTC().Format("2006-01-02T15:04:05.000Z"))
	}
	return out
}
