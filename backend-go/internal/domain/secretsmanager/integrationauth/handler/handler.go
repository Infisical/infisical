// Package handler declares the /api/v1/integration-auth routes of legacy native integrations.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/models"
	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, audit: auditLog}
}

var (
	tags               = []string{"Integrations"}
	userAuth           = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	userOrIdentityAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

// integrationAuthJSON is integrationAuthPubSchema.
type integrationAuthJSON struct {
	ID          string    `json:"id"`
	ProjectID   string    `json:"projectId"`
	Integration string    `json:"integration"`
	TeamID      *string   `json:"teamId"`
	URL         *string   `json:"url"`
	Namespace   *string   `json:"namespace"`
	AccountID   *string   `json:"accountId"`
	Metadata    any       `json:"metadata"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

func toJSON(a *models.IntegrationAuth) integrationAuthJSON {
	out := integrationAuthJSON{
		ID: a.ID, ProjectID: a.ProjectID, Integration: a.Integration, TeamID: a.TeamID, URL: a.URL,
		Namespace: a.Namespace, AccountID: a.AccountID, CreatedAt: a.CreatedAt, UpdatedAt: a.UpdatedAt,
	}
	if a.Metadata != nil {
		out.Metadata = a.Metadata
	}
	return out
}

type integrationAuthRes struct {
	IntegrationAuth integrationAuthJSON `json:"integrationAuth"`
}

type integrationAuthsRes struct {
	IntegrationAuth []integrationAuthJSON `json:"integrationAuth"`
}

type optionJSON struct {
	Name        string  `json:"name"`
	Slug        string  `json:"slug"`
	SyncSlug    *string `json:"syncSlug,omitempty"`
	ClientSlug  *string `json:"clientSlug,omitempty"`
	Image       string  `json:"image"`
	IsAvailable bool    `json:"isAvailable"`
	Type        string  `json:"type"`
	ClientID    *string `json:"clientId,omitempty"`
	DocsLink    string  `json:"docsLink"`
}

type optionsRes struct {
	IntegrationOptions []optionJSON `json:"integrationOptions"`
}

type idReq struct {
	IntegrationAuthID string `path:"integrationAuthId" doc:"The ID of integration authentication object."`
}

func (r *idReq) id() string { return strings.TrimSpace(r.IntegrationAuthID) }

// credentialsBody is the credential part shared by the create and update bodies.
type credentialsBody struct {
	AccessID     *string `json:"accessId" doc:"The unique authorized access ID of the external integration provider."`
	AccessToken  *string `json:"accessToken" doc:"The unique authorized access token of the external integration provider."`
	AWSRoleARN   *string `json:"awsAssumeIamRoleArn" validate:"omitempty,url" doc:"The AWS IAM Role to be assumed by Infisical"`
	URL          *string `json:"url" validate:"omitempty,url"`
	Namespace    *string `json:"namespace"`
	RefreshToken *string `json:"refreshToken" doc:"The refresh token for integration authorization."`
}

func trimmed(v *string) *string {
	if v == nil {
		return nil
	}
	s := strings.TrimSpace(*v)
	return &s
}

func value(v *string) string {
	if v == nil {
		return ""
	}
	return strings.TrimSpace(*v)
}

func (b credentialsBody) credentials() service.Credentials {
	return service.Credentials{
		AccessID: value(b.AccessID), AccessToken: value(b.AccessToken),
		AWSRoleARN: value(b.AWSRoleARN), RefreshToken: value(b.RefreshToken),
	}
}

type updateReq struct {
	IntegrationAuthID string `path:"integrationAuthId" doc:"The ID of integration authentication object to update."`
	Body              struct {
		Integration *string `json:"integration" validate:"omitempty,oneof=azure-key-vault aws-parameter-store aws-secret-manager gcp-secret-manager heroku vercel netlify github gitlab render railway flyio laravel-forge circleci databricks travisci teamcity supabase checkly qovery terraform-cloud hashicorp-vault cloudflare-pages cloudflare-workers bitbucket codefresh windmill digital-ocean-app-platform cloud-66 northflank hasura-cloud rundeck azure-devops azure-app-configuration octopus-deploy" doc:"The slug of integration for the auth object."`
		credentialsBody
	}
}

type createReq struct {
	Body struct {
		WorkspaceID *string `json:"workspaceId" validate:"required" doc:"The ID of the project to create the integration auth for."`
		Integration *string `json:"integration" validate:"required" doc:"The slug of integration for the auth object."`
		credentialsBody
	}
}

type deleteAllReq struct {
	Integration *string `query:"integration" validate:"required" doc:"The slug of the integration to be unauthorized."`
	ProjectID   *string `query:"projectId" validate:"required" doc:"The ID of the project to delete the integration auth from."`
}

type duplicateReq struct {
	IntegrationAuthID string `path:"integrationAuthId"`
	Body              struct {
		ProjectID *string `json:"projectId" validate:"required"`
	}
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, typ audit.EventType, metadata any) {
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{Type: typ, Metadata: metadata}})
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, optionsRes]{
		Method: http.MethodGet, Path: "/integration-options", Tags: tags, Description: "List of integrations available.",
		RateLimit: route.ReadLimit, Auth: userOrIdentityAuth,
		Handler: func(context.Context, *route.Empty) (*optionsRes, error) {
			options := h.svc.Options()
			out := make([]optionJSON, 0, len(options))
			for _, o := range options {
				out = append(out, optionJSON{Name: o.Name, Slug: o.Slug, SyncSlug: o.SyncSlug, ClientSlug: o.ClientSlug,
					Image: o.Image, IsAvailable: o.IsAvailable, Type: o.Type, ClientID: o.ClientID})
			}
			return &optionsRes{IntegrationOptions: out}, nil
		},
	})

	route.Register(r, route.Route[idReq, integrationAuthRes]{
		Method: http.MethodGet, Path: "/{integrationAuthId}", OperationID: "getIntegrationAuth", Tags: tags,
		Description: "Get details of an integration authorization by auth object id.", RateLimit: route.ReadLimit, Auth: userOrIdentityAuth,
		Handler: func(ctx context.Context, req *idReq) (*integrationAuthRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			a, err := h.svc.Get(ctx, actor, req.id())
			if err != nil {
				return nil, err
			}
			return &integrationAuthRes{IntegrationAuth: toJSON(a)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, integrationAuthRes]{
		Method: http.MethodPatch, Path: "/{integrationAuthId}", OperationID: "updateIntegrationAuth", Tags: tags,
		Description: "Update the integration authentication object required for syncing secrets.", RateLimit: route.WriteLimit, Auth: userOrIdentityAuth,
		Handler: func(ctx context.Context, req *updateReq) (*integrationAuthRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			a, err := h.svc.Update(ctx, actor, service.UpdateInput{
				ID: strings.TrimSpace(req.IntegrationAuthID), Integration: models.Kind(value(req.Body.Integration)),
				Namespace: trimmed(req.Body.Namespace), URL: trimmed(req.Body.URL), Credentials: req.Body.credentials(),
			})
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, a.ProjectID, audit.EventTypeUpdateIntegrationAuth, audit.UpdateIntegrationAuthEventMetadata{Integration: a.Integration})
			return &integrationAuthRes{IntegrationAuth: toJSON(a)}, nil
		},
	})

	route.Register(r, route.Route[deleteAllReq, integrationAuthsRes]{
		Method: http.MethodDelete, Path: "/", OperationID: "deleteIntegrationAuths", Tags: tags,
		Description: "Remove all integration's auth object from the project.", RateLimit: route.WriteLimit, Auth: userOrIdentityAuth,
		Handler: func(ctx context.Context, req *deleteAllReq) (*integrationAuthsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, integration := value(req.ProjectID), value(req.Integration)
			deleted, err := h.svc.DeleteByIntegration(ctx, actor, projectID, integration)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, projectID, audit.EventTypeUnauthorizeIntegration, audit.UnauthorizeIntegrationEventMetadata{Integration: integration})
			out := make([]integrationAuthJSON, 0, len(deleted))
			for i := range deleted {
				out = append(out, toJSON(&deleted[i]))
			}
			return &integrationAuthsRes{IntegrationAuth: out}, nil
		},
	})

	route.Register(r, route.Route[idReq, integrationAuthRes]{
		Method: http.MethodDelete, Path: "/{integrationAuthId}", OperationID: "deleteIntegrationAuth", Tags: tags,
		Description: "Remove an integration auth object by object id.", RateLimit: route.WriteLimit, Auth: userOrIdentityAuth,
		Handler: func(ctx context.Context, req *idReq) (*integrationAuthRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			a, err := h.svc.Delete(ctx, actor, req.id())
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, a.ProjectID, audit.EventTypeUnauthorizeIntegration, audit.UnauthorizeIntegrationEventMetadata{Integration: a.Integration})
			return &integrationAuthRes{IntegrationAuth: toJSON(a)}, nil
		},
	})

	route.Register(r, route.Route[createReq, integrationAuthRes]{
		Method: http.MethodPost, Path: "/access-token", OperationID: "createIntegrationAuth", Tags: tags,
		Description: "Create the integration authentication object required for syncing secrets.", RateLimit: route.WriteLimit, Auth: userOrIdentityAuth,
		Handler: func(ctx context.Context, req *createReq) (*integrationAuthRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID := value(req.Body.WorkspaceID)
			a, err := h.svc.CreateFromToken(ctx, actor, service.CreateInput{
				ProjectID: projectID, Integration: value(req.Body.Integration),
				Namespace: trimmed(req.Body.Namespace), URL: trimmed(req.Body.URL), Credentials: req.Body.credentials(),
			})
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, projectID, audit.EventTypeAuthorizeIntegration, audit.AuthorizeIntegrationEventMetadata{Integration: a.Integration})
			return &integrationAuthRes{IntegrationAuth: toJSON(a)}, nil
		},
	})

	route.Register(r, route.Route[duplicateReq, integrationAuthRes]{
		Method: http.MethodPost, Path: "/{integrationAuthId}/duplicate", RateLimit: route.WriteLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *duplicateReq) (*integrationAuthRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			a, err := h.svc.Duplicate(ctx, actor, strings.TrimSpace(req.IntegrationAuthID), value(req.Body.ProjectID))
			if err != nil {
				return nil, err
			}
			return &integrationAuthRes{IntegrationAuth: toJSON(a)}, nil
		},
	})

	registerPending(r)
}

// NotImplementedMessage answers the routes that call a provider's API.
const NotImplementedMessage = "Native integration provider lookups are not yet supported by this server"

// TODO(port): legacy-integrations-migration — these routes call each provider's API (OAuth code
// exchange, app and team listings) and refuse with 501 until those clients are ported.
var pending = []struct {
	method, path, operationID string
}{
	{http.MethodPost, "/oauth-token", "exchangeOauthToken"},
	{http.MethodGet, "/{integrationAuthId}/apps", ""},
	{http.MethodGet, "/{integrationAuthId}/teams", ""},
	{http.MethodGet, "/{integrationAuthId}/vercel/branches", ""},
	{http.MethodGet, "/{integrationAuthId}/checkly/groups", ""},
	{http.MethodGet, "/{integrationAuthId}/github/orgs", ""},
	{http.MethodGet, "/{integrationAuthId}/github/envs", ""},
	{http.MethodGet, "/{integrationAuthId}/qovery/orgs", ""},
	{http.MethodGet, "/{integrationAuthId}/aws-secrets-manager/kms-keys", ""},
	{http.MethodGet, "/{integrationAuthId}/qovery/projects", ""},
	{http.MethodGet, "/{integrationAuthId}/qovery/environments", ""},
	{http.MethodGet, "/{integrationAuthId}/qovery/apps", ""},
	{http.MethodGet, "/{integrationAuthId}/qovery/containers", ""},
	{http.MethodGet, "/{integrationAuthId}/qovery/jobs", ""},
	{http.MethodGet, "/{integrationAuthId}/heroku/pipelines", ""},
	{http.MethodGet, "/{integrationAuthId}/railway/environments", ""},
	{http.MethodGet, "/{integrationAuthId}/railway/services", ""},
	{http.MethodGet, "/{integrationAuthId}/bitbucket/workspaces", ""},
	{http.MethodGet, "/{integrationAuthId}/bitbucket/environments", ""},
	{http.MethodGet, "/{integrationAuthId}/northflank/secret-groups", ""},
	{http.MethodGet, "/{integrationAuthId}/teamcity/build-configs", ""},
	{http.MethodGet, "/{integrationAuthId}/octopus-deploy/scope-values", ""},
	{http.MethodGet, "/{integrationAuthId}/vercel/custom-environments", ""},
	{http.MethodGet, "/{integrationAuthId}/octopus-deploy/spaces", ""},
	{http.MethodGet, "/{integrationAuthId}/circleci/organizations", ""},
}

func registerPending(r *route.Router) {
	for _, p := range pending {
		limit := route.ReadLimit
		if p.method != http.MethodGet {
			limit = route.WriteLimit
		}
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: p.method, Path: p.path, OperationID: p.operationID, RateLimit: limit, Auth: userAuth,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
				return nil, errutil.NotImplemented(NotImplementedMessage)
			},
		})
	}
}
