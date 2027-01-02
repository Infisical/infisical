package handler

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/group/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type deletedGroupRes struct {
	ID        uuid.UUID `json:"id"`
	OrgID     uuid.UUID `json:"orgId"`
	Name      string    `json:"name"`
	Slug      string    `json:"slug"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type machineIdentityWriteRes struct {
	ID string `json:"id"`
}

type roleInput struct {
	Role                     string  `json:"role" validate:"max=255"`
	IsTemporary              bool    `json:"isTemporary" default:"false"`
	TemporaryMode            *string `json:"temporaryMode,omitempty" enum:"relative"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
}

type createGroupMembershipBody struct {
	Role  *string      `json:"role,omitempty" default:"no-access"`
	Roles *[]roleInput `json:"roles,omitempty" validate:"omitempty,max=50,dive"`
}

type updateGroupMembershipBody struct {
	Roles []roleInput `json:"roles" validate:"required,min=1,max=50,dive"`
}

type legacyCreateGroupMembershipReq struct {
	ProjectID     string `path:"projectId"`
	GroupIDOrName string `path:"groupIdOrName"`
	Body          createGroupMembershipBody
}

type legacyUpdateGroupMembershipReq struct {
	ProjectID string `path:"projectId"`
	GroupID   string `path:"groupId"`
	Body      updateGroupMembershipBody
}

type createGroupMembershipReq struct {
	ProjectID string    `path:"projectId"`
	GroupID   uuid.UUID `path:"groupId"`
	Body      createGroupMembershipBody
}

type updateGroupMembershipReq struct {
	ProjectID string    `path:"projectId"`
	GroupID   uuid.UUID `path:"groupId"`
	Body      updateGroupMembershipBody
}

type groupMembershipRow struct {
	ID        uuid.UUID `json:"id"`
	ProjectID string    `json:"projectId"`
	GroupID   uuid.UUID `json:"groupId"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type groupMembershipRowRes struct {
	GroupMembership groupMembershipRow `json:"groupMembership"`
}

type updatedGroupMembershipRole struct {
	ID                       uuid.UUID  `json:"id"`
	Role                     string     `json:"role"`
	ProjectMembershipID      uuid.UUID  `json:"projectMembershipId"`
	CustomRoleID             *uuid.UUID `json:"customRoleId"`
	IsTemporary              bool       `json:"isTemporary"`
	TemporaryMode            *string    `json:"temporaryMode"`
	TemporaryRange           *string    `json:"temporaryRange"`
	TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime"`
	TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime"`
	CreatedAt                time.Time  `json:"createdAt"`
	UpdatedAt                time.Time  `json:"updatedAt"`
}

type updatedGroupMembershipRes struct {
	Roles []updatedGroupMembershipRole `json:"roles"`
}

var groupWriteAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

func parseRoleInputs(inputs []roleInput) ([]access.RoleInput, error) {
	roles := make([]access.RoleInput, 0, len(inputs))
	for i, input := range inputs {
		role := access.RoleInput{Role: input.Role, IsTemporary: input.IsTemporary}
		if input.IsTemporary {
			path := strconv.Itoa(i)
			if value(input.TemporaryMode) != "relative" {
				return nil, errutil.Invalid("Invalid temporary permission mode", "roles", path, "temporaryMode")
			}
			role.TemporaryRange = value(input.TemporaryRange)
			duration, ok := access.ParseRange(role.TemporaryRange)
			if !ok || duration <= 0 || len(role.TemporaryRange) > 64 {
				return nil, errutil.Invalid("Temporary range must be a positive number", "roles", path, "temporaryRange")
			}
			start, err := time.Parse(time.RFC3339Nano, value(input.TemporaryAccessStartTime))
			if err != nil || !strings.HasSuffix(value(input.TemporaryAccessStartTime), "Z") {
				return nil, errutil.Invalid("Invalid datetime", "roles", path, "temporaryAccessStartTime")
			}
			role.TemporaryAccessStartTime = &start
		}
		roles = append(roles, role)
	}
	return roles, nil
}

func (b createGroupMembershipBody) roleInputs() ([]access.RoleInput, error) {
	role := "no-access"
	if b.Role != nil {
		role = strings.TrimSpace(*b.Role)
		if role == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", "role")
		}
	}
	if b.Roles != nil {
		return parseRoleInputs(*b.Roles)
	}
	return []access.RoleInput{{Role: role}}, nil
}

func toMembershipRow(member *access.Membership) *groupMembershipRowRes {
	return &groupMembershipRowRes{GroupMembership: groupMembershipRow{
		ID: member.ID(), ProjectID: member.ProjectID(), GroupID: member.Actor().ID,
		CreatedAt: member.CreatedAt(), UpdatedAt: member.UpdatedAt(),
	}}
}

func toUpdatedMembership(member *access.Membership) *updatedGroupMembershipRes {
	roles := member.Roles()
	res := &updatedGroupMembershipRes{Roles: make([]updatedGroupMembershipRole, 0, len(roles))}
	for _, assignment := range roles {
		r := assignment.Record()
		out := updatedGroupMembershipRole{
			ID: r.ID, Role: r.Role, ProjectMembershipID: member.ID(), CustomRoleID: r.CustomRoleID,
			IsTemporary: r.IsTemporary, TemporaryAccessStartTime: r.TemporaryAccessStartTime, TemporaryAccessEndTime: r.TemporaryAccessEndTime,
			CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		}
		if r.IsTemporary {
			out.TemporaryMode, out.TemporaryRange = &r.TemporaryMode, &r.TemporaryRange
		}
		res.Roles = append(res.Roles, out)
	}
	return res
}

func (h *Handler) createProjectGroup(ctx context.Context, projectID, group string, body createGroupMembershipBody, legacy bool) (*service.ProjectGroupResult, error) {
	roles, err := body.roleInputs()
	if err != nil {
		return nil, err
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	return h.svc.CreateProjectGroup(ctx, actor, service.ProjectGroupChange{
		ProjectID: strings.TrimSpace(projectID), Group: strings.TrimSpace(group), Roles: roles, Legacy: legacy,
	})
}

func (h *Handler) updateProjectGroup(ctx context.Context, projectID, group string, body updateGroupMembershipBody) (*updatedGroupMembershipRes, error) {
	roles, err := parseRoleInputs(body.Roles)
	if err != nil {
		return nil, err
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	result, err := h.svc.UpdateProjectGroup(ctx, actor, service.ProjectGroupChange{
		ProjectID: strings.TrimSpace(projectID), Group: strings.TrimSpace(group), Roles: roles,
	})
	if err != nil {
		return nil, err
	}
	return toUpdatedMembership(result.Membership), nil
}

func (h *Handler) deleteProjectGroup(ctx context.Context, projectID, group string) (*groupMembershipRowRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	result, err := h.svc.DeleteProjectGroup(ctx, actor, service.ProjectGroupChange{
		ProjectID: strings.TrimSpace(projectID), Group: strings.TrimSpace(group),
	})
	if err != nil {
		return nil, err
	}
	return toMembershipRow(result.Membership), nil
}

func (h *Handler) registerLegacyProjectGroupWrites(r *route.Router, v *projectGroupRoutes, tags []string) {
	add, update, remove := "Add group to project", "Update group in project", "Remove group from project"
	if v.deprecated {
		const replacement = "/api/v1/projects/:projectId/memberships/groups/:groupId"
		add = "Deprecated: Use POST " + replacement + " instead. " + add + "."
		update = "Deprecated: Use PATCH " + replacement + " instead. " + update + "."
		remove = "Deprecated: Use DELETE " + replacement + " instead. " + remove + "."
	}
	route.Register(r, route.Route[legacyCreateGroupMembershipReq, groupMembershipRowRes]{
		Method: http.MethodPost, Path: "/{projectId}/groups/{groupIdOrName}", OperationID: v.addID, Tags: tags,
		Description: add, Deprecated: v.deprecated, RateLimit: route.WriteLimit, Auth: groupWriteAuth,
		Handler: func(ctx context.Context, req *legacyCreateGroupMembershipReq) (*groupMembershipRowRes, error) {
			result, err := h.createProjectGroup(ctx, req.ProjectID, req.GroupIDOrName, req.Body, true)
			if err != nil {
				return nil, err
			}
			return toMembershipRow(result.Membership), nil
		},
	})
	route.Register(r, route.Route[legacyUpdateGroupMembershipReq, updatedGroupMembershipRes]{
		Method: http.MethodPatch, Path: "/{projectId}/groups/{groupId}", OperationID: v.updateID, Tags: tags,
		Description: update, Deprecated: v.deprecated, Auth: groupWriteAuth,
		Handler: func(ctx context.Context, req *legacyUpdateGroupMembershipReq) (*updatedGroupMembershipRes, error) {
			return h.updateProjectGroup(ctx, req.ProjectID, req.GroupID, req.Body)
		},
	})
	route.Register(r, route.Route[projectGroupReq, groupMembershipRowRes]{
		Method: http.MethodDelete, Path: "/{projectId}/groups/{groupId}", OperationID: v.removeID, Tags: tags,
		Description: remove, Deprecated: v.deprecated, RateLimit: route.WriteLimit, Auth: groupWriteAuth,
		Handler: func(ctx context.Context, req *projectGroupReq) (*groupMembershipRowRes, error) {
			return h.deleteProjectGroup(ctx, req.ProjectID, req.GroupID)
		},
	})
}

func (h *Handler) registerProjectGroupMembershipWrites(r *route.Router, tags []string) {
	const path = "/{projectId}/memberships/groups/{groupId}"
	route.Register(r, route.Route[createGroupMembershipReq, groupMembershipRes]{
		Method: http.MethodPost, Path: path, OperationID: "createProjectGroupMembership", Tags: tags,
		Description: "Add a group from the organization to the project by creating a project group membership.",
		RateLimit:   route.WriteLimit, Auth: groupWriteAuth,
		Handler: func(ctx context.Context, req *createGroupMembershipReq) (*groupMembershipRes, error) {
			result, err := h.createProjectGroup(ctx, req.ProjectID, req.GroupID.String(), req.Body, false)
			if err != nil {
				return nil, err
			}
			return &groupMembershipRes{GroupMembership: toGroupMembership(result.Full, membershipsAPIShape)}, nil
		},
	})
	route.Register(r, route.Route[updateGroupMembershipReq, updatedGroupMembershipRes]{
		Method: http.MethodPatch, Path: path, OperationID: "updateProjectGroupMembership", Tags: tags,
		Description: "Update project group membership roles.", RateLimit: route.WriteLimit, Auth: groupWriteAuth,
		Handler: func(ctx context.Context, req *updateGroupMembershipReq) (*updatedGroupMembershipRes, error) {
			return h.updateProjectGroup(ctx, req.ProjectID, req.GroupID.String(), req.Body)
		},
	})
	route.Register(r, route.Route[projectGroupMembershipReq, groupMembershipRowRes]{
		Method: http.MethodDelete, Path: path, OperationID: "removeProjectGroupMembership", Tags: tags,
		Description: "Remove group from project.", RateLimit: route.WriteLimit, Auth: groupWriteAuth,
		Handler: func(ctx context.Context, req *projectGroupMembershipReq) (*groupMembershipRowRes, error) {
			return h.deleteProjectGroup(ctx, req.ProjectID, req.GroupID.String())
		},
	})
}
