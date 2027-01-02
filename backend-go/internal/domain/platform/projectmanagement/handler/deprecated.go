package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// The deprecated /api/v1/workspace and /api/v2/workspace project routes answer like their
// /api/v1/projects successors under the response keys older clients read.
// Spec: backend/src/server/routes/v1/deprecated-project-router.ts and v2/deprecated-project-router.ts.

type workspaceReq struct {
	WorkspaceID string `path:"workspaceId"`
}

// workspaceWithEnv is the deprecated routers' projectWithEnv schema, which predates deletedEnvironments.
type workspaceWithEnv struct {
	project
	LegacyID     string               `json:"_id"`
	Environments []environment        `json:"environments"`
	Roles        []service.ListedRole `json:"roles,omitempty"`
}

func toWorkspaceWithEnv(p projectWithEnv) workspaceWithEnv {
	return workspaceWithEnv{project: p.project, LegacyID: p.LegacyID, Environments: p.Environments, Roles: p.Roles}
}

type workspaceListRes struct {
	Workspaces []workspaceWithEnv `json:"workspaces"`
	TotalCount int                `json:"totalCount"`
}

type workspaceRes struct {
	Workspace workspaceWithEnv `json:"workspace"`
}

type workspaceWriteRes struct {
	Workspace project `json:"workspace"`
}

type workspaceUpdateReq struct {
	WorkspaceID string `path:"workspaceId"`
	Body        updateProjectBody
}

type workspaceSearchReq struct {
	Body struct {
		Limit          *int    `json:"limit"`
		Offset         int     `json:"offset"`
		Type           string  `json:"type" validate:"omitempty,oneof=secret-manager cert-manager kms secret-scanning pam agent-vault infra-management"`
		OrderBy        string  `json:"orderBy" validate:"omitempty,oneof=name createdAt"`
		OrderDirection string  `json:"orderDirection" validate:"omitempty,oneof=asc desc"`
		Name           *string `json:"name"`
	}
}

// RegisterDeprecatedV1 mounts the routes relative to /api/v1/workspace.
func (h *Handler) RegisterDeprecatedV1(r *route.Router) {
	h.registerWorkspaceIntegrations(r)
	route.Register(r, route.Route[listReq, workspaceListRes]{
		Method: http.MethodGet, Path: "/", Hidden: true, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *listReq) (*workspaceListRes, error) {
			res, err := h.listProjects(ctx, req)
			if err != nil {
				return nil, err
			}
			out := &workspaceListRes{Workspaces: make([]workspaceWithEnv, len(res.Projects)), TotalCount: res.TotalCount}
			for i, p := range res.Projects {
				out.Workspaces[i] = toWorkspaceWithEnv(p)
			}
			return out, nil
		},
	})
	route.Register(r, route.Route[workspaceSearchReq, searchRes]{
		Method: http.MethodPost, Path: "/search", Hidden: true, RateLimit: route.ReadLimit,
		Auth:     route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *workspaceSearchReq) error { return validateSearchName(req.Body.Name) },
		Handler: func(ctx context.Context, req *workspaceSearchReq) (*searchRes, error) {
			in := searchReq{}
			in.Body.Limit, in.Body.Offset, in.Body.Type = req.Body.Limit, req.Body.Offset, req.Body.Type
			in.Body.OrderBy, in.Body.OrderDirection, in.Body.Name = req.Body.OrderBy, req.Body.OrderDirection, req.Body.Name
			return h.searchProjects(ctx, &in)
		},
	})
	route.Register(r, route.Route[workspaceReq, workspaceRes]{
		Method: http.MethodGet, Path: "/{workspaceId}", Tags: []string{"Projects"}, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeServiceToken, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *workspaceReq) (*workspaceRes, error) {
			res, err := h.getProject(ctx, &getReq{ProjectID: req.WorkspaceID})
			if err != nil {
				return nil, err
			}
			return &workspaceRes{Workspace: toWorkspaceWithEnv(res.Project)}, nil
		},
	})
	h.registerWorkspaceAuditRetention(r)
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	route.Register(r, route.Route[workspaceReq, workspaceWriteRes]{
		Method: http.MethodDelete, Path: "/{workspaceId}", Tags: []string{"Projects"}, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *workspaceReq) (*workspaceWriteRes, error) {
			res, err := h.deleteProject(ctx, &deleteProjectReq{ID: req.WorkspaceID, Hard: "false"})
			if err != nil {
				return nil, err
			}
			return &workspaceWriteRes{Workspace: *res.Project}, nil
		},
	})
	route.Register(r, route.Route[workspaceUpdateReq, workspaceWriteRes]{
		Method: http.MethodPatch, Path: "/{workspaceId}", Tags: []string{"Projects"}, RateLimit: route.WriteLimit, Auth: write,
		Validate: func(ctx context.Context, req *workspaceUpdateReq) error {
			return validateUpdateProject(ctx, &updateProjectReq{ID: req.WorkspaceID, Body: req.Body})
		},
		Handler: func(ctx context.Context, req *workspaceUpdateReq) (*workspaceWriteRes, error) {
			res, err := h.updateProject(ctx, &updateProjectReq{ID: req.WorkspaceID, Body: deprecatedUpdate(req.Body)})
			if err != nil {
				return nil, err
			}
			return &workspaceWriteRes{Workspace: res.Project}, nil
		},
	})
}

// deprecatedUpdate keeps the fields the v1 workspace route forwards; the rest of the body is
// accepted and ignored.
func deprecatedUpdate(b updateProjectBody) updateProjectBody {
	return updateProjectBody{
		Name: b.Name, AutoCapitalization: b.AutoCapitalization, HasDeleteProtection: b.HasDeleteProtection, Slug: b.Slug,
		SecretSharing: b.SecretSharing, ShowSnapshotsLegacy: b.ShowSnapshotsLegacy, SecretDetectionIgnoreValues: b.SecretDetectionIgnoreValues,
	}
}

type workspaceCreateRes struct {
	Project workspaceWithEnv `json:"project"`
}

type slugReq struct {
	Slug string `path:"slug" validate:"required,max=64"`
}

type slugUpdateReq struct {
	Slug string `path:"slug" validate:"required,max=64"`
	Body struct {
		Name                *string `json:"name,omitempty"`
		Description         *string `json:"description,omitempty"`
		AutoCapitalization  *bool   `json:"autoCapitalization,omitempty"`
		HasDeleteProtection *bool   `json:"hasDeleteProtection,omitempty"`
	}
}

// RegisterDeprecatedV2 mounts the routes relative to /api/v2/workspace.
func (h *Handler) RegisterDeprecatedV2(r *route.Router) {
	tags := []string{"Projects"}
	route.Register(r, route.Route[createProjectReq, workspaceCreateRes]{
		Method: http.MethodPost, Path: "/", Description: "Create a new project", Tags: tags,
		RateLimit: route.ProjectCreationLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: validateCreateProject,
		Handler: func(ctx context.Context, req *createProjectReq) (*workspaceCreateRes, error) {
			res, err := h.createProject(ctx, req)
			if err != nil {
				return nil, err
			}
			return &workspaceCreateRes{Project: toWorkspaceWithEnv(res.Project)}, nil
		},
	})
	route.Register(r, route.Route[slugReq, project]{
		Method: http.MethodDelete, Path: "/{slug}", Description: "Delete project", Tags: tags, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *slugReq) (*project, error) {
			id, err := h.projectIDBySlug(ctx, req.Slug)
			if err != nil {
				return nil, err
			}
			res, err := h.deleteProject(ctx, &deleteProjectReq{ID: id, Hard: "false"})
			if err != nil {
				return nil, err
			}
			return res.Project, nil
		},
	})
	route.Register(r, route.Route[getBySlugReq, workspaceWithEnv]{
		Method: http.MethodGet, Path: "/{slug}", Description: "Get project details by slug", Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *getBySlugReq) (*workspaceWithEnv, error) {
			res, err := h.getProjectBySlug(ctx, req)
			if err != nil {
				return nil, err
			}
			out := toWorkspaceWithEnv(*res)
			return &out, nil
		},
	})
	route.Register(r, route.Route[slugUpdateReq, project]{
		Method: http.MethodPatch, Path: "/{slug}", Description: "Update project", Tags: tags, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(ctx context.Context, req *slugUpdateReq) error {
			b := updateProjectBody{Name: req.Body.Name, Description: req.Body.Description}
			return validateUpdateProject(ctx, &updateProjectReq{Body: b})
		},
		Handler: func(ctx context.Context, req *slugUpdateReq) (*project, error) {
			id, err := h.projectIDBySlug(ctx, req.Slug)
			if err != nil {
				return nil, err
			}
			b := updateProjectBody{Name: req.Body.Name, Description: req.Body.Description,
				AutoCapitalization: req.Body.AutoCapitalization, HasDeleteProtection: req.Body.HasDeleteProtection}
			res, err := h.updateProject(ctx, &updateProjectReq{ID: id, Body: b})
			if err != nil {
				return nil, err
			}
			return &res.Project, nil
		},
	})
}

func (h *Handler) projectIDBySlug(ctx context.Context, slug string) (string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return "", err
	}
	return h.svc.ProjectIDBySlug(ctx, actor, strings.TrimSpace(slug))
}
