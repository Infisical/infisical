package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/project"
)

type identityAddReq struct {
	ProjectID  string `path:"projectId"`
	IdentityID string `path:"identityId"`
	Body       struct {
		Role  *string     `json:"role,omitempty"`
		Roles []roleInput `json:"roles,omitempty" validate:"max=50,dive"`
	}
}
type identityUpdateReq struct {
	ProjectID  string `path:"projectId"`
	IdentityID string `path:"identityId"`
	Body       updateBody
}
type projectIdentityRow struct {
	ID         uuid.UUID `json:"id"`
	ProjectID  string    `json:"projectId"`
	IdentityID uuid.UUID `json:"identityId"`
	CreatedAt  time.Time `json:"createdAt"`
	UpdatedAt  time.Time `json:"updatedAt"`
}
type identityWriteRes struct {
	IdentityMembership projectIdentityRow `json:"identityMembership"`
}

type orgIdentityDeleteReq struct {
	IdentityID string `path:"identityId" validate:"uuid"`
}

type orgIdentityDeleteRes struct {
	IdentityMembership struct {
		ID         uuid.UUID `json:"id"`
		OrgID      string    `json:"orgId"`
		IdentityID uuid.UUID `json:"identityId"`
		CreatedAt  time.Time `json:"createdAt"`
		UpdatedAt  time.Time `json:"updatedAt"`
	} `json:"identityMembership"`
}

func (h *Handler) RegisterOrganizationIdentityMemberships(r *route.Router) {
	route.Register(r, route.Route[orgIdentityDeleteReq, orgIdentityDeleteRes]{
		Method: http.MethodDelete, Path: "/identity-memberships/{identityId}", OperationID: "deleteOrganizationIdentityMembership",
		Tags: []string{"Organization Identity Membership"}, RateLimit: route.WriteLimit, Auth: identityWriteAuth,
		Description: "Remove a linked machine identity from the organization the token is scoped to. Its access to the organization's projects is revoked.",
		Handler: func(context.Context, *orgIdentityDeleteReq) (*orgIdentityDeleteRes, error) {
			// TODO(port): machine-identities — require authentication to enforce scoped revocation markers.
			return nil, errutil.NotImplemented("Organization identity membership deletion is not implemented")
		},
	})
}

func identityWriteResponse(m *access.Membership) *identityWriteRes {
	return &identityWriteRes{IdentityMembership: projectIdentityRow{
		ID: m.ID(), ProjectID: m.ProjectID(), IdentityID: m.Actor().ID, CreatedAt: m.CreatedAt(), UpdatedAt: m.Record().UpdatedAt}}
}

func (h *Handler) addIdentityMembership(ctx context.Context, req *identityAddReq) (*identityWriteRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	inputs := req.Body.Roles
	if inputs == nil {
		role := project.RoleNoAccess
		if req.Body.Role != nil {
			role = strings.TrimSpace(*req.Body.Role)
		}
		if role == "" {
			return nil, errutil.BadRequest("You must provide either role or roles field")
		}
		inputs = []roleInput{{Role: role}}
	}
	roles, err := (updateBody{Roles: inputs}).parseRoles()
	if err != nil {
		return nil, err
	}
	member, err := h.svc.AddIdentityMembership(ctx, actor, strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID), roles)
	if err != nil {
		return nil, err
	}
	return identityWriteResponse(member), nil
}

func (h *Handler) updateIdentityMembership(ctx context.Context, req *identityUpdateReq) (*updateRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	roles, err := req.Body.parseRoles()
	if err != nil {
		return nil, err
	}
	member, err := h.svc.UpdateIdentityMembership(ctx, actor, strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID), roles)
	if err != nil {
		return nil, err
	}
	return updatedMembershipRoles(member, member.ID().String()), nil
}

func (h *Handler) registerIdentityDelete(r *route.Router, path, operation string) {
	route.Register(r, route.Route[identityReq, identityWriteRes]{Method: http.MethodDelete, Path: path, OperationID: operation, Tags: identityTags,
		Description: "Delete project identity memberships", RateLimit: route.WriteLimit, Auth: identityWriteAuth,
		Handler: func(ctx context.Context, req *identityReq) (*identityWriteRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			member, err := h.svc.RemoveIdentityMembership(ctx, actor, strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID), operation != "")
			if err != nil {
				return nil, err
			}
			return identityWriteResponse(member), nil
		}})
}

func (h *Handler) registerLegacyIdentityWrites(r *route.Router) {
	route.Register(r, route.Route[identityAddReq, identityWriteRes]{Method: http.MethodPost, Path: legacyIdentityPath,
		Tags: identityTags, Description: "Create project identity membership", RateLimit: route.WriteLimit, Auth: identityWriteAuth, Handler: h.addIdentityMembership})
	route.Register(r, route.Route[identityUpdateReq, updateRes]{Method: http.MethodPatch, Path: legacyIdentityPath,
		Tags: identityTags, Description: "Update project identity membership", RateLimit: route.WriteLimit, Auth: identityWriteAuth, Handler: h.updateIdentityMembership})
	h.registerIdentityDelete(r, legacyIdentityPath, "")
}
