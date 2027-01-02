package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type GroupMemberships interface {
	ListGroupMemberships(context.Context, *auth.Identity, models.GroupMembershipFilter) ([]models.GroupMembership, int, error)
	GetGroupMembership(context.Context, *auth.Identity, uuid.UUID) (*models.GroupMembership, error)
}

type (
	orgGroupRole struct {
		ID                       uuid.UUID  `json:"id"`
		Role                     string     `json:"role"`
		CustomRoleName           *string    `json:"customRoleName"`
		CustomRoleSlug           *string    `json:"customRoleSlug"`
		IsTemporary              bool       `json:"isTemporary"`
		TemporaryMode            *string    `json:"temporaryMode"`
		TemporaryRange           *string    `json:"temporaryRange"`
		TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime"`
		TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime"`
		CreatedAt                time.Time  `json:"createdAt"`
		UpdatedAt                time.Time  `json:"updatedAt"`
	}
	orgGroup struct {
		ID    uuid.UUID  `json:"id"`
		Name  string     `json:"name"`
		Slug  string     `json:"slug"`
		OrgID *uuid.UUID `json:"orgId,omitempty"`
	}
	orgGroupMembership struct {
		ID        uuid.UUID      `json:"id"`
		GroupID   uuid.UUID      `json:"groupId"`
		Group     orgGroup       `json:"group"`
		Roles     []orgGroupRole `json:"roles"`
		CreatedAt time.Time      `json:"createdAt"`
		UpdatedAt time.Time      `json:"updatedAt"`
	}
	listGroupMembershipsReq struct {
		Limit          int      `query:"limit" default:"100" validate:"min=1,max=100"`
		Offset         int      `query:"offset" default:"0" validate:"min=0"`
		Search         *string  `query:"search"`
		Roles          []string `query:"roles"`
		OrderBy        *string  `query:"orderBy" validate:"omitempty,oneof=name slug role" enum:"name,slug,role"`
		OrderDirection *string  `query:"orderDirection" validate:"omitempty,oneof=asc desc" enum:"asc,desc"`
	}
	listGroupMembershipsRes struct {
		GroupMemberships []orgGroupMembership `json:"groupMemberships"`
		TotalCount       int                  `json:"totalCount"`
	}
	getGroupMembershipReq struct {
		GroupID string `path:"groupId" validate:"uuid"`
	}
	getGroupMembershipRes struct {
		GroupMembership orgGroupMembership `json:"groupMembership"`
	}
)

func toOrgGroupMembership(m *models.GroupMembership) orgGroupMembership {
	roles := make([]orgGroupRole, 0, len(m.Roles))
	for _, r := range m.Roles {
		roles = append(roles, orgGroupRole{ID: r.ID, Role: r.Role, CustomRoleName: r.CustomRoleName, CustomRoleSlug: r.CustomRoleSlug,
			IsTemporary: r.IsTemporary, TemporaryMode: r.TemporaryMode, TemporaryRange: r.TemporaryRange,
			TemporaryAccessStartTime: r.TemporaryAccessStartTime, TemporaryAccessEndTime: r.TemporaryAccessEndTime,
			CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt})
	}
	return orgGroupMembership{ID: m.ID, GroupID: m.Group.ID, Roles: roles, CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt,
		Group: orgGroup{ID: m.Group.ID, Name: m.Group.Name, Slug: m.Group.Slug, OrgID: m.Group.OrgID}}
}

func (h *Handler) registerGroupMembershipReads(r *route.Router) {
	tags := []string{"Groups"}
	authModes := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	route.Register(r, route.Route[listGroupMembershipsReq, listGroupMembershipsRes]{
		Method: http.MethodGet, Path: "/memberships/groups", OperationID: "listOrganizationGroupMemberships", Tags: tags,
		Description: "List organization group memberships", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: h.listGroupMemberships,
	})
	route.Register(r, route.Route[getGroupMembershipReq, getGroupMembershipRes]{
		Method: http.MethodGet, Path: "/memberships/groups/{groupId}", OperationID: "getOrganizationGroupMembership", Tags: tags,
		Description: "Get organization group membership by group ID.", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: h.getGroupMembership,
	})
}

func (h *Handler) listGroupMemberships(ctx context.Context, req *listGroupMembershipsReq) (*listGroupMembershipsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	filter := models.GroupMembershipFilter{Limit: req.Limit, Offset: req.Offset}
	if req.Search != nil {
		filter.Search = *req.Search
	}
	// A single roles value is one role even when it holds a comma, as in the TS schema.
	if req.Roles != nil {
		filter.Roles = route.Request(ctx).URL.Query()["roles"]
	}
	if req.OrderBy != nil {
		filter.OrderBy = models.GroupMembershipOrder(*req.OrderBy)
	}
	filter.Descending = req.OrderDirection != nil && *req.OrderDirection == "desc"
	memberships, total, err := h.memberships.ListGroupMemberships(ctx, actor, filter)
	if err != nil {
		return nil, err
	}
	out := make([]orgGroupMembership, 0, len(memberships))
	for i := range memberships {
		out = append(out, toOrgGroupMembership(&memberships[i]))
	}
	return &listGroupMembershipsRes{GroupMemberships: out, TotalCount: total}, nil
}

func (h *Handler) getGroupMembership(ctx context.Context, req *getGroupMembershipReq) (*getGroupMembershipRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	membership, err := h.memberships.GetGroupMembership(ctx, actor, uuid.MustParse(req.GroupID))
	if err != nil {
		return nil, err
	}
	return &getGroupMembershipRes{GroupMembership: toOrgGroupMembership(membership)}, nil
}
