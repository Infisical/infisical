// Package handler declares the /api/v3/external-migration routes (EnvKey, Vault and Doppler imports).
package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/externalmigration/models"
	"github.com/infisical/api/internal/domain/platform/externalmigration/service"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// NotImplementedMessage answers every route of this package until it is ported.
const NotImplementedMessage = "External migrations are not yet supported by this server"

type pendingRoute struct {
	method      string
	path        string
	operationID string
	rateLimit   route.RateLimit
	auth        route.AuthSpec
}

var (
	userAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	jwtOnly  = route.Auth(auth.AuthModeJWT)
)

// TODO(port): legacy-integrations-migration — these routes are declared with their TS method, path,
// operationId, auth and rate limit, and refuse with 501 until their behavior is ported.
var pending = []pendingRoute{
	{http.MethodPost, "/env-key", "importEnvKeyDataV3", route.WriteLimit, jwtOnly},
	{http.MethodPost, "/vault", "importVaultDataV3", route.WriteLimit, jwtOnly},
	{http.MethodGet, "/vault/namespaces", "getVaultNamespacesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/policies", "getVaultPoliciesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/mounts", "getVaultMountsV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/auth-mounts", "getVaultAuthMountsV3", route.ReadLimit, userAuth},
	{http.MethodPost, "/vault/import-secrets", "importVaultSecretsV3", route.WriteLimit, jwtOnly},
	{http.MethodGet, "/vault/kubernetes-roles", "getVaultKubernetesRolesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/database-roles", "getVaultDatabaseRolesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/secret-paths", "getVaultSecretPathsV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/auth-roles/kubernetes", "getVaultKubernetesAuthRolesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/ldap-roles", "getVaultLdapRolesV3", route.ReadLimit, userAuth},
	{http.MethodPost, "/doppler/import-secrets", "importDopplerSecretsV3", route.WriteLimit, jwtOnly},
}

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type customMigrationReq struct {
	Provider models.Provider `path:"provider" validate:"oneof=vault env-key doppler" enum:"vault,env-key,doppler"`
}

type dopplerProjectsReq struct {
	ConnectionID uuid.UUID `query:"connectionId" validate:"required"`
}

type dopplerProjectReq struct {
	ConnectionID uuid.UUID `query:"connectionId" validate:"required"`
	ProjectSlug  string    `query:"projectSlug" validate:"required,min=1"`
}

type dopplerProject struct {
	ID          string  `json:"id"`
	Slug        string  `json:"slug"`
	Name        string  `json:"name"`
	Description *string `json:"description"`
}

type dopplerProjectsRes struct {
	Projects []dopplerProject `json:"projects"`
}

type dopplerEnvironment struct {
	ID       string  `json:"id"`
	Slug     string  `json:"slug"`
	Name     string  `json:"name"`
	Project  string  `json:"project"`
	ParentID *string `json:"parentId"`
}

type dopplerEnvironmentsRes struct {
	Environments []dopplerEnvironment `json:"environments"`
}

type dopplerConfig struct {
	Name        string `json:"name"`
	Root        bool   `json:"root"`
	Locked      bool   `json:"locked"`
	Environment string `json:"environment"`
	Project     string `json:"project"`
}

type dopplerConfigsRes struct {
	Configs []dopplerConfig `json:"configs"`
}

type customMigrationRes struct {
	Enabled bool `json:"enabled"`
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[customMigrationReq, customMigrationRes]{
		Method: http.MethodGet, Path: "/custom-migration-enabled/{provider}", OperationID: "getCustomMigrationEnabledV3",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *customMigrationReq) (*customMigrationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			enabled, err := h.svc.HasCustomVaultMigration(ctx, actor, req.Provider)
			if err != nil {
				return nil, err
			}
			return &customMigrationRes{Enabled: enabled}, nil
		},
	})
	route.Register(r, route.Route[dopplerProjectsReq, dopplerProjectsRes]{
		Method: http.MethodGet, Path: "/doppler/projects", OperationID: "getDopplerProjectsV3",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *dopplerProjectsReq) (*dopplerProjectsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projects, err := h.svc.DopplerProjects(ctx, actor, req.ConnectionID)
			if err != nil {
				return nil, err
			}
			res := &dopplerProjectsRes{Projects: make([]dopplerProject, 0, len(projects))}
			for _, p := range projects {
				res.Projects = append(res.Projects, dopplerProject{ID: p.ID, Slug: p.Slug, Name: p.Name, Description: p.Description})
			}
			return res, nil
		},
	})
	route.Register(r, route.Route[dopplerProjectReq, dopplerEnvironmentsRes]{
		Method: http.MethodGet, Path: "/doppler/environments", OperationID: "getDopplerEnvironmentsV3",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *dopplerProjectReq) (*dopplerEnvironmentsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			environments, err := h.svc.DopplerEnvironments(ctx, actor, req.ConnectionID, req.ProjectSlug)
			if err != nil {
				return nil, err
			}
			res := &dopplerEnvironmentsRes{Environments: make([]dopplerEnvironment, 0, len(environments))}
			for _, e := range environments {
				res.Environments = append(res.Environments, dopplerEnvironment{ID: e.ID, Slug: e.Slug, Name: e.Name, Project: e.Project, ParentID: e.ParentID})
			}
			return res, nil
		},
	})
	route.Register(r, route.Route[dopplerProjectReq, dopplerConfigsRes]{
		Method: http.MethodGet, Path: "/doppler/doppler-configs", OperationID: "getDopplerConfigsV3",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *dopplerProjectReq) (*dopplerConfigsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			configs, err := h.svc.DopplerConfigs(ctx, actor, req.ConnectionID, req.ProjectSlug)
			if err != nil {
				return nil, err
			}
			res := &dopplerConfigsRes{Configs: make([]dopplerConfig, 0, len(configs))}
			for _, c := range configs {
				res.Configs = append(res.Configs, dopplerConfig{Name: c.Name, Root: c.Root, Locked: c.Locked, Environment: c.Environment, Project: c.Project})
			}
			return res, nil
		},
	})
	for _, p := range pending {
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: p.method, Path: p.path, OperationID: p.operationID, RateLimit: p.rateLimit, Auth: p.auth,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
				return nil, errutil.NotImplemented(NotImplementedMessage)
			},
		})
	}
}
