// Package handler serves the organization role routes and the actor's organization permissions,
// mounted at /api/v1/organization.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orgrole/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type Audit interface {
	RecordOrFail(context.Context, *auth.Identity, *audit.RecordInput) error
}

type RoleChange string

const (
	RoleCreated RoleChange = "created"
	RoleUpdated RoleChange = "updated"
	RoleDeleted RoleChange = "deleted"
)

type Telemetry interface {
	CustomRoleChanged(ctx context.Context, actor *auth.Identity, change RoleChange, properties map[string]any)
}

type Handler struct {
	service   *service.Service
	audit     Audit
	telemetry Telemetry
}

func New(svc *service.Service, audits Audit, telemetry Telemetry) *Handler {
	return &Handler{service: svc, audit: audits, telemetry: telemetry}
}

type role struct {
	ID          uuid.UUID   `json:"id"`
	Name        string      `json:"name"`
	Description *string     `json:"description"`
	Slug        string      `json:"slug"`
	Permissions []casl.Rule `json:"permissions"`
	CreatedAt   time.Time   `json:"createdAt"`
	UpdatedAt   time.Time   `json:"updatedAt"`
	OrgID       uuid.UUID   `json:"orgId"`
}

type roleSummary struct {
	ID          uuid.UUID `json:"id"`
	Name        string    `json:"name"`
	Description *string   `json:"description"`
	Slug        string    `json:"slug"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
	OrgID       uuid.UUID `json:"orgId"`
}

func toRole(v *service.View) role {
	rules := v.Permissions
	if rules == nil {
		rules = []casl.Rule{}
	}
	return role{ID: v.ID, Name: v.Name, Description: v.Description, Slug: v.Slug, Permissions: rules,
		CreatedAt: v.CreatedAt, UpdatedAt: v.UpdatedAt, OrgID: v.OrgID}
}

type roleRes struct {
	Role role `json:"role"`
}

type listRes struct {
	Roles []roleSummary `json:"roles"`
}

type createReq struct {
	Body struct {
		Slug        string          `json:"slug" doc:"The slug of the role."`
		Name        string          `json:"name" doc:"The name of the role."`
		Description *string         `json:"description" doc:"The description for the role."`
		Permissions []roleRuleInput `json:"permissions" validate:"required" doc:"The permissions assigned to the role."`
	}
}

type updateReq struct {
	RoleID string `path:"roleId"`
	Body   struct {
		Slug        *string          `json:"slug" doc:"The slug of the role."`
		Name        *string          `json:"name" doc:"The name of the role."`
		Description json.RawMessage  `json:"description" doc:"The description for the role."`
		Permissions *[]roleRuleInput `json:"permissions" doc:"The permissions assigned to the role."`
	}
}

type roleIDReq struct {
	RoleID string `path:"roleId"`
}

type roleSlugReq struct {
	RoleSlug string `path:"roleSlug"`
}

type heldMembership struct {
	ID    uuid.UUID  `json:"id"`
	Roles []roleName `json:"roles"`
}

type roleName struct {
	Role string `json:"role"`
}

type permissionsRes struct {
	Memberships []heldMembership `json:"memberships"`
	Permissions json.RawMessage  `json:"permissions"`
}

func utf16Len(s string) int { return len(utf16.Encode([]rune(s))) }

func validateRoleSlug(raw string) (string, error) {
	slug := strings.TrimSpace(raw)
	switch {
	case slug == "":
		return "", errutil.Invalid("Slug field must be at least 1 lowercase character", "slug")
	case utf16Len(slug) > 64:
		return "", errutil.Invalid("Slug field must be at most 64 lowercase characters", "slug")
	case accesscontrol.Slugify(slug) != slug:
		return "", errutil.Invalid("Slug field can only contain lowercase letters, numbers, and hyphens", "slug")
	case slices.Contains(orgpermission.MembershipRoleSlugs, slug):
		return "", errutil.Invalid("Please choose a different slug, the slug you have entered is reserved", "slug")
	}
	return slug, nil
}

func validateDescription(description *string) (*string, error) {
	if description == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*description)
	if utf16Len(trimmed) > 255 {
		return nil, errutil.Invalid("String must contain at most 255 character(s)", "description")
	}
	return &trimmed, nil
}

func (h *Handler) Register(r *route.Router) {
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	readAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"Organization Roles"}
	route.Register(r, route.Route[createReq, roleRes]{
		Method: http.MethodPost, Path: "/roles", OperationID: "createOrganizationRole", Description: "Create an organization role",
		Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.create,
	})
	route.Register(r, route.Route[roleIDReq, roleRes]{
		Method: http.MethodGet, Path: "/roles/{roleId}", OperationID: "getOrganizationRoleById", Description: "Get an organization role",
		Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *roleIDReq) (*roleRes, error) {
			return h.read(ctx, func(actor *auth.Identity) (*service.View, error) {
				return h.service.GetRoleByID(ctx, actor, req.RoleID)
			})
		},
	})
	route.Register(r, route.Route[updateReq, roleRes]{
		Method: http.MethodPatch, Path: "/roles/{roleId}", OperationID: "updateOrganizationRole", Description: "Update an organization role",
		Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.update,
	})
	route.Register(r, route.Route[roleIDReq, roleRes]{
		Method: http.MethodDelete, Path: "/roles/{roleId}", OperationID: "deleteOrganizationRole", Description: "Delete an organization role",
		Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.remove,
	})
	route.Register(r, route.Route[route.Empty, listRes]{
		Method: http.MethodGet, Path: "/roles", OperationID: "listOrganizationRoles", Description: "List organization roles",
		Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth, Handler: h.list,
	})
	route.Register(r, route.Route[roleSlugReq, roleRes]{
		Method: http.MethodGet, Path: "/roles/slug/{roleSlug}", OperationID: "getOrganizationRoleBySlug", Description: "Get an organization role by slug",
		Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *roleSlugReq) (*roleRes, error) {
			return h.read(ctx, func(actor *auth.Identity) (*service.View, error) {
				return h.service.GetRoleBySlug(ctx, actor, req.RoleSlug)
			})
		},
	})
	route.Register(r, route.Route[route.Empty, permissionsRes]{
		Method: http.MethodGet, Path: "/permissions", OperationID: "getOrganizationPermissions",
		RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), Handler: h.permissions,
	})
}

func (h *Handler) create(ctx context.Context, req *createReq) (*roleRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	slug, err := validateRoleSlug(req.Body.Slug)
	if err != nil {
		return nil, err
	}
	name := strings.TrimSpace(req.Body.Name)
	if name == "" {
		return nil, errutil.Invalid("String must contain at least 1 character(s)", "name")
	}
	if utf16Len(name) > 255 {
		return nil, errutil.Invalid("String must contain at most 255 character(s)", "name")
	}
	description, err := validateDescription(req.Body.Description)
	if err != nil {
		return nil, err
	}
	rules, err := parseRoleRules(req.Body.Permissions)
	if err != nil {
		return nil, err
	}
	view, err := h.service.CreateRole(ctx, actor, service.CreateInput{Slug: slug, Name: name, Description: description, Rules: rules})
	if err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(rules)
	if err != nil {
		return nil, errutil.InternalServer("Failed to encode permissions").WithErr(err)
	}
	err = h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{Event: audit.Event{Type: audit.EventTypeCreateOrgRole,
		Metadata: audit.OrgRoleCreateEventMetadata{RoleID: view.ID.String(), Slug: slug, Name: name, Description: description, Permissions: string(encoded)}}})
	if err != nil {
		return nil, err
	}
	h.telemetry.CustomRoleChanged(ctx, actor, RoleCreated, map[string]any{
		"roleId": view.ID.String(), "name": name, "slug": slug, "scope": "organization",
	})
	return &roleRes{Role: toRole(view)}, nil
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*roleRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	var in service.UpdateInput
	if req.Body.Slug != nil {
		slug, err := validateRoleSlug(*req.Body.Slug)
		if err != nil {
			return nil, err
		}
		in.Slug = &slug
	}
	if req.Body.Name != nil {
		name := strings.TrimSpace(*req.Body.Name)
		if utf16Len(name) > 255 {
			return nil, errutil.Invalid("String must contain at most 255 character(s)", "name")
		}
		in.Name = &name
	}
	if raw := req.Body.Description; len(raw) > 0 {
		if string(raw) == "null" {
			in.ClearDescription = true
		} else {
			var text string
			if err := json.Unmarshal(raw, &text); err != nil {
				return nil, errutil.Invalid("Expected string, received "+jsonKind(raw), "description")
			}
			if in.Description, err = validateDescription(&text); err != nil {
				return nil, err
			}
		}
	}
	var encodedRules *string
	if req.Body.Permissions != nil {
		rules, err := parseRoleRules(*req.Body.Permissions)
		if err != nil {
			return nil, err
		}
		in.Rules, in.ReplaceRules = rules, true
		encoded, err := json.Marshal(rules)
		if err != nil {
			return nil, errutil.InternalServer("Failed to encode permissions").WithErr(err)
		}
		text := string(encoded)
		encodedRules = &text
	}
	view, err := h.service.UpdateRole(ctx, actor, req.RoleID, in)
	if err != nil {
		return nil, err
	}
	err = h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{Event: audit.Event{Type: audit.EventTypeUpdateOrgRole,
		Metadata: audit.OrgRoleUpdateEventMetadata{RoleID: view.ID.String(), Slug: in.Slug, Name: in.Name, Description: in.Description, Permissions: encodedRules}}})
	if err != nil {
		return nil, err
	}
	properties := map[string]any{"roleId": view.ID.String(), "scope": "organization"}
	if in.Name != nil {
		properties["name"] = *in.Name
	}
	if in.Slug != nil {
		properties["slug"] = *in.Slug
	}
	h.telemetry.CustomRoleChanged(ctx, actor, RoleUpdated, properties)
	return &roleRes{Role: toRole(view)}, nil
}

func jsonKind(raw json.RawMessage) string {
	switch strings.TrimSpace(string(raw))[0] {
	case '{':
		return "object"
	case '[':
		return "array"
	case 't', 'f':
		return "boolean"
	default:
		return "number"
	}
}

func (h *Handler) remove(ctx context.Context, req *roleIDReq) (*roleRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	view, err := h.service.DeleteRole(ctx, actor, req.RoleID)
	if err != nil {
		return nil, err
	}
	err = h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{Event: audit.Event{Type: audit.EventTypeDeleteOrgRole,
		Metadata: audit.OrgRoleDeleteEventMetadata{RoleID: view.ID.String(), Slug: view.Slug, Name: view.Name}}})
	if err != nil {
		return nil, err
	}
	h.telemetry.CustomRoleChanged(ctx, actor, RoleDeleted, map[string]any{
		"roleId": view.ID.String(), "name": view.Name, "slug": view.Slug, "scope": "organization",
	})
	return &roleRes{Role: toRole(view)}, nil
}

func (h *Handler) read(ctx context.Context, find func(*auth.Identity) (*service.View, error)) (*roleRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	view, err := find(actor)
	if err != nil {
		return nil, err
	}
	return &roleRes{Role: toRole(view)}, nil
}

func (h *Handler) list(ctx context.Context, _ *route.Empty) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	views, err := h.service.ListRoles(ctx, actor)
	if err != nil {
		return nil, err
	}
	res := &listRes{Roles: make([]roleSummary, len(views))}
	for i, v := range views {
		res.Roles[i] = roleSummary{ID: v.ID, Name: v.Name, Description: v.Description, Slug: v.Slug,
			CreatedAt: v.CreatedAt, UpdatedAt: v.UpdatedAt, OrgID: v.OrgID}
	}
	return res, nil
}

func (h *Handler) permissions(ctx context.Context, _ *route.Empty) (*permissionsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	held, err := h.service.GetPermissions(ctx, actor)
	if err != nil {
		return nil, err
	}
	res := &permissionsRes{Permissions: held.Packed, Memberships: make([]heldMembership, len(held.Memberships))}
	for i, m := range held.Memberships {
		roles := make([]roleName, len(m.Roles))
		for j, slug := range m.Roles {
			roles[j] = roleName{Role: slug}
		}
		res.Memberships[i] = heldMembership{ID: m.ID, Roles: roles}
	}
	return res, nil
}
