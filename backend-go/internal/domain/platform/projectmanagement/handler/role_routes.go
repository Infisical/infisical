package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type RoleTelemetry interface {
	RecordRoleChange(context.Context, *auth.Identity, telemetrymodels.Event, map[string]any)
}

type roleRoutes struct {
	h         *Handler
	legacy    bool
	telemetry RoleTelemetry
}
type projectRoleListReq struct {
	Project string `path:"projectId"`
}
type projectRoleCreateReq struct {
	Project string `path:"projectId"`
	Body    roleBody
}
type projectRoleWriteReq struct {
	Project string `path:"projectId"`
	RoleID  string `path:"roleId"`
	Body    roleBody
}
type projectRoleDeleteReq struct {
	Project string `path:"projectId"`
	RoleID  string `path:"roleId"`
}
type projectRoleSlugReq struct {
	Project string `path:"projectId"`
	Slug    string `path:"roleSlug"`
}
type workspaceRoleListReq struct {
	Project string `path:"projectSlug"`
}
type workspaceRoleCreateReq struct {
	Project string `path:"projectSlug"`
	Body    roleBody
}
type workspaceRoleWriteReq struct {
	Project string `path:"projectSlug"`
	RoleID  string `path:"roleId"`
	Body    roleBody
}
type workspaceRoleDeleteReq struct {
	Project string `path:"projectSlug"`
	RoleID  string `path:"roleId"`
}
type workspaceRoleSlugReq struct {
	Project string `path:"projectSlug"`
	Slug    string `path:"slug"`
}

func (h *Handler) RegisterProjectRoles(r *route.Router, telemetry RoleTelemetry) {
	h.registerProjectRoles(r, telemetry, "V1")
	rr := roleRoutes{h: h}
	type request struct {
		RoleID string `path:"roleId"`
	}
	route.Register(r, route.Route[request, roleResponse]{
		Method: http.MethodGet, Path: "/roles/{roleId}", OperationID: "getProjectRoleByIdV1", Tags: []string{"Project Roles"},
		RateLimit: route.ReadLimit, Auth: projectRoleReadAuth,
		Handler: func(ctx context.Context, q *request) (*roleResponse, error) { return rr.byID(ctx, q.RoleID) },
	})
}

func (h *Handler) RegisterWorkspaceRolesV2(r *route.Router, telemetry RoleTelemetry) {
	h.registerProjectRoles(r, telemetry, "")
}

var projectRoleReadAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
var projectRoleWriteAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

func (h *Handler) registerProjectRoles(r *route.Router, telemetry RoleTelemetry, suffix string) {
	rr := roleRoutes{h: h, telemetry: telemetry}
	tags := []string{"Project Roles"}
	route.Register(r, route.Route[projectRoleCreateReq, roleResponse]{
		Method: http.MethodPost, Path: "/{projectId}/roles", OperationID: "createProjectRole" + suffix, Tags: tags,
		RateLimit: route.WriteLimit, Auth: projectRoleWriteAuth,
		Handler: func(ctx context.Context, q *projectRoleCreateReq) (*roleResponse, error) {
			return rr.write(ctx, q.Project, "", q.Body, true)
		},
	})
	route.Register(r, route.Route[projectRoleWriteReq, roleResponse]{
		Method: http.MethodPatch, Path: "/{projectId}/roles/{roleId}", OperationID: "updateProjectRole" + suffix, Tags: tags,
		RateLimit: route.WriteLimit, Auth: projectRoleWriteAuth,
		Handler: func(ctx context.Context, q *projectRoleWriteReq) (*roleResponse, error) {
			return rr.write(ctx, q.Project, q.RoleID, q.Body, false)
		},
	})
	route.Register(r, route.Route[projectRoleDeleteReq, roleResponse]{
		Method: http.MethodDelete, Path: "/{projectId}/roles/{roleId}", OperationID: "deleteProjectRole" + suffix, Tags: tags,
		RateLimit: route.WriteLimit, Auth: projectRoleWriteAuth,
		Handler: func(ctx context.Context, q *projectRoleDeleteReq) (*roleResponse, error) {
			return rr.remove(ctx, q.Project, q.RoleID)
		},
	})
	route.Register(r, route.Route[projectRoleListReq, listRoleResponse]{
		Method: http.MethodGet, Path: "/{projectId}/roles", OperationID: "listProjectRoles" + suffix, Tags: tags,
		RateLimit: route.ReadLimit, Auth: projectRoleReadAuth,
		Handler: func(ctx context.Context, q *projectRoleListReq) (*listRoleResponse, error) {
			return rr.list(ctx, q.Project)
		},
	})
	route.Register(r, route.Route[projectRoleSlugReq, roleResponse]{
		Method: http.MethodGet, Path: "/{projectId}/roles/slug/{roleSlug}", OperationID: "getProjectRoleBySlug" + suffix, Tags: tags,
		RateLimit: route.ReadLimit, Auth: projectRoleReadAuth,
		Handler: func(ctx context.Context, q *projectRoleSlugReq) (*roleResponse, error) {
			return rr.bySlug(ctx, q.Project, q.Slug)
		},
	})
}

func (h *Handler) RegisterWorkspaceRolesV1(r *route.Router, telemetry RoleTelemetry) {
	rr := roleRoutes{h: h, legacy: true, telemetry: telemetry}
	route.Register(r, route.Route[workspaceRoleCreateReq, roleResponse]{
		Method: http.MethodPost, Path: "/{projectSlug}/roles",
		RateLimit: route.WriteLimit, Auth: projectRoleWriteAuth,
		Handler: func(ctx context.Context, q *workspaceRoleCreateReq) (*roleResponse, error) {
			return rr.write(ctx, q.Project, "", q.Body, true)
		},
	})
	route.Register(r, route.Route[workspaceRoleWriteReq, roleResponse]{
		Method: http.MethodPatch, Path: "/{projectSlug}/roles/{roleId}",
		RateLimit: route.WriteLimit, Auth: projectRoleWriteAuth,
		Handler: func(ctx context.Context, q *workspaceRoleWriteReq) (*roleResponse, error) {
			return rr.write(ctx, q.Project, q.RoleID, q.Body, false)
		},
	})
	route.Register(r, route.Route[workspaceRoleDeleteReq, roleResponse]{
		Method: http.MethodDelete, Path: "/{projectSlug}/roles/{roleId}",
		RateLimit: route.WriteLimit, Auth: projectRoleWriteAuth,
		Handler: func(ctx context.Context, q *workspaceRoleDeleteReq) (*roleResponse, error) {
			return rr.remove(ctx, q.Project, q.RoleID)
		},
	})
	route.Register(r, route.Route[workspaceRoleListReq, listRoleResponse]{
		Method: http.MethodGet, Path: "/{projectSlug}/roles",
		RateLimit: route.ReadLimit, Auth: projectRoleReadAuth,
		Handler: func(ctx context.Context, q *workspaceRoleListReq) (*listRoleResponse, error) {
			return rr.list(ctx, q.Project)
		},
	})
	route.Register(r, route.Route[workspaceRoleSlugReq, roleResponse]{
		Method: http.MethodGet, Path: "/{projectSlug}/roles/slug/{slug}",
		RateLimit: route.ReadLimit, Auth: projectRoleReadAuth,
		Handler: func(ctx context.Context, q *workspaceRoleSlugReq) (*roleResponse, error) {
			return rr.bySlug(ctx, q.Project, q.Slug)
		},
	})
}

type roleSummary struct {
	ID          uuid.UUID `json:"id"`
	Name        string    `json:"name"`
	Description *string   `json:"description"`
	Slug        string    `json:"slug"`
	ProjectID   string    `json:"projectId"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

func summarizeRole(r *service.ListedRole) roleSummary {
	return roleSummary{ID: r.ID, Name: r.Name, Description: r.Description, Slug: r.Slug, ProjectID: r.ProjectID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
}

type rolePermission struct {
	Subject    string         `json:"subject,omitempty"`
	Action     []string       `json:"action"`
	Conditions map[string]any `json:"conditions,omitempty"`
	Inverted   bool           `json:"inverted,omitempty"`
}

type roleResponse struct {
	Role struct {
		roleSummary
		Permissions []rolePermission `json:"permissions"`
	} `json:"role"`
}

type listRoleResponse struct {
	Roles []roleSummary `json:"roles"`
}

func (rr roleRoutes) response(r *service.ListedRole) (*roleResponse, error) {
	var rules []casl.Rule
	if err := json.Unmarshal(r.Permissions, &rules); err != nil {
		return nil, err
	}
	out := &roleResponse{}
	out.Role.roleSummary = summarizeRole(r)
	out.Role.Permissions = make([]rolePermission, 0, len(rules))
	for _, rule := range rules {
		var subject string
		if len(rule.Subject) != 0 {
			subject = rule.Subject[0]
		}
		actions := []string(rule.Action)
		if rr.legacy {
			switch subject {
			case "dynamic-secrets", "secret-imports":
				continue
			case "secret-folders":
				actions = []string{}
				for _, action := range rule.Action {
					if action == "read" {
						actions = append(actions, action)
					}
				}
			}
			if len(actions) == 0 {
				continue
			}
		}
		out.Role.Permissions = append(out.Role.Permissions, rolePermission{Subject: subject, Action: actions, Conditions: rule.Conditions, Inverted: rule.Inverted})
	}
	return out, nil
}

func (rr roleRoutes) project(ctx context.Context, name string) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	id := strings.TrimSpace(name)
	if rr.legacy {
		id, err = rr.h.svc.ResolveRoleProjectSlug(ctx, actor, id)
	}
	return actor, id, err
}

func (rr roleRoutes) list(ctx context.Context, project string) (*listRoleResponse, error) {
	actor, id, err := rr.project(ctx, project)
	if err != nil {
		return nil, err
	}
	roles, err := rr.h.svc.ListProjectRoles(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	out := &listRoleResponse{Roles: make([]roleSummary, 0, len(roles))}
	for i := range roles {
		out.Roles = append(out.Roles, summarizeRole(&roles[i]))
	}
	return out, nil
}

func (rr roleRoutes) bySlug(ctx context.Context, project, slug string) (*roleResponse, error) {
	actor, id, err := rr.project(ctx, project)
	if err != nil {
		return nil, err
	}
	role, err := rr.h.svc.GetProjectRoleBySlug(ctx, actor, id, strings.TrimSpace(slug))
	if err != nil {
		return nil, err
	}
	return rr.response(&role)
}

func (rr roleRoutes) byID(ctx context.Context, rawID string) (*roleResponse, error) {
	id, err := uuid.Parse(strings.TrimSpace(rawID))
	if err != nil || len(strings.TrimSpace(rawID)) != 36 {
		return nil, &errutil.ValidationError{Issues: []errutil.Issue{{Code: "invalid_string", Message: "Invalid uuid", Path: []any{"roleId"}}}}
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	role, err := rr.h.svc.GetProjectRoleByID(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	return rr.response(&role)
}

func (rr roleRoutes) event(ctx context.Context, actor *auth.Identity, role *service.ListedRole, kind auditlog.EventType, telemetryEvent telemetrymodels.Event, metadata any, props map[string]any) {
	rr.h.record(ctx, actor, role.ProjectID, kind, metadata)
	if rr.telemetry != nil {
		props["roleId"], props["scope"] = role.ID.String(), "project"
		rr.telemetry.RecordRoleChange(ctx, actor, telemetryEvent, props)
	}
}

func (rr roleRoutes) write(ctx context.Context, project, roleID string, body roleBody, creating bool) (*roleResponse, error) {
	changes, err := body.changes(creating, rr.legacy)
	if err != nil {
		return nil, err
	}
	var packed *string
	if changes.Rules != nil {
		b, err := casl.PackRules(changes.Rules)
		if err != nil {
			return nil, err
		}
		packed = new(string(b))
	}
	actor, id, err := rr.project(ctx, project)
	if err != nil {
		return nil, err
	}
	var role service.ListedRole
	props := map[string]any{}
	if changes.Name != nil {
		props["name"] = *changes.Name
	}
	if changes.Slug != nil {
		props["slug"] = *changes.Slug
	}
	meta := map[string]any{}
	if changes.Description != nil {
		meta["description"] = *changes.Description
	}
	if changes.ClearDescription {
		meta["description"] = nil
	}
	if packed != nil {
		meta["permissions"] = *packed
	}
	if creating {
		role, err = rr.h.svc.CreateProjectRole(ctx, actor, id, accessservice.CreateRoleInput{
			Slug: *changes.Slug, Name: *changes.Name, Description: changes.Description, Rules: changes.Rules,
		})
		if err != nil {
			return nil, err
		}
		meta["roleId"], meta["slug"], meta["name"] = role.ID.String(), *changes.Slug, *changes.Name
		rr.event(ctx, actor, &role, auditlog.EventTypeCreateProjectRole, telemetrymodels.EventCustomRoleCreated, meta, props)
	} else {
		role, err = rr.h.svc.UpdateProjectRole(ctx, actor, id, strings.TrimSpace(roleID), changes)
		if err != nil {
			return nil, err
		}
		meta["roleId"], meta["slug"], meta["name"] = role.ID.String(), role.Slug, role.Name
		props["permissionsUpdated"] = packed != nil
		rr.event(ctx, actor, &role, auditlog.EventTypeUpdateProjectRole, telemetrymodels.EventCustomRoleUpdated, meta, props)
	}
	return rr.response(&role)
}

func (rr roleRoutes) remove(ctx context.Context, project, roleID string) (*roleResponse, error) {
	actor, id, err := rr.project(ctx, project)
	if err != nil {
		return nil, err
	}
	role, err := rr.h.svc.DeleteProjectRole(ctx, actor, id, strings.TrimSpace(roleID))
	if err != nil {
		return nil, err
	}
	rr.event(ctx, actor, &role, auditlog.EventTypeDeleteProjectRole, telemetrymodels.EventCustomRoleDeleted,
		auditlog.ProjectRoleDeleteEventMetadata{RoleID: role.ID.String(), Slug: role.Slug, Name: role.Name},
		map[string]any{"slug": role.Slug, "name": role.Name})
	return rr.response(&role)
}
