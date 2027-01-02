package handler

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type roleInput struct {
	Role                     string  `json:"role" validate:"max=255"`
	IsTemporary              bool    `json:"isTemporary" default:"false"`
	TemporaryMode            *string `json:"temporaryMode,omitempty" enum:"relative"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
}

type updateBody struct {
	Roles []roleInput `json:"roles" validate:"required,min=1,max=50,dive"`
}

type updateReq struct {
	ProjectID    string `path:"projectId"`
	MembershipID string `path:"membershipId"`
	Body         updateBody
}

type workspaceUpdateReq struct {
	WorkspaceID  string `path:"workspaceId"`
	MembershipID string `path:"membershipId"`
	Body         updateBody
}

type updatedRole struct {
	ID                       uuid.UUID  `json:"id"`
	Role                     string     `json:"role"`
	ProjectMembershipID      string     `json:"projectMembershipId"`
	CustomRoleID             *uuid.UUID `json:"customRoleId"`
	IsTemporary              bool       `json:"isTemporary"`
	TemporaryMode            *string    `json:"temporaryMode"`
	TemporaryRange           *string    `json:"temporaryRange"`
	TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime"`
	TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime"`
	CreatedAt                time.Time  `json:"createdAt"`
	UpdatedAt                time.Time  `json:"updatedAt"`
}

type updateRes struct {
	Roles []updatedRole `json:"roles"`
}

func (b updateBody) roleInputs() ([]access.RoleInput, error) {
	roles, err := b.parseRoles()
	if err != nil {
		return nil, err
	}
	for _, role := range roles {
		if !role.IsTemporary {
			return roles, nil
		}
	}
	return nil, errutil.Invalid("At least one long lived role is required", "roles")
}

func (b updateBody) parseRoles() ([]access.RoleInput, error) {
	roles := make([]access.RoleInput, 0, len(b.Roles))
	for i, input := range b.Roles {
		role := access.RoleInput{Role: input.Role, IsTemporary: input.IsTemporary}
		if input.IsTemporary {
			index := strconv.Itoa(i)
			if input.TemporaryMode == nil || *input.TemporaryMode != "relative" {
				return nil, errutil.Invalid("Invalid temporary permission mode", "roles", index, "temporaryMode")
			}
			if input.TemporaryRange != nil {
				role.TemporaryRange = *input.TemporaryRange
			}
			duration, ok := access.ParseRange(role.TemporaryRange)
			if !ok || duration <= 0 || len(role.TemporaryRange) > 64 {
				return nil, errutil.Invalid("Temporary range must be a positive number", "roles", index, "temporaryRange")
			}
			if input.TemporaryAccessStartTime == nil || !strings.HasSuffix(*input.TemporaryAccessStartTime, "Z") {
				return nil, errutil.Invalid("Invalid datetime", "roles", index, "temporaryAccessStartTime")
			}
			start, err := time.Parse(time.RFC3339Nano, *input.TemporaryAccessStartTime)
			if err != nil {
				return nil, errutil.Invalid("Invalid datetime", "roles", index, "temporaryAccessStartTime")
			}
			role.TemporaryAccessStartTime = &start
		}
		roles = append(roles, role)
	}
	return roles, nil
}

func (h *Handler) updateRoles(ctx context.Context, projectID, membershipID string, body updateBody, canonical bool) (*updateRes, error) {
	inputs, err := body.roleInputs()
	if err != nil {
		return nil, err
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	member, err := h.svc.UpdateRoles(ctx, actor, strings.TrimSpace(projectID), strings.TrimSpace(membershipID), inputs, canonical)
	if err != nil {
		return nil, err
	}
	return updatedMembershipRoles(member, strings.TrimSpace(membershipID)), nil
}

func updatedMembershipRoles(member *access.Membership, membershipID string) *updateRes {
	result := &updateRes{Roles: make([]updatedRole, 0, len(member.Roles()))}
	for _, assignment := range member.Roles() {
		r := assignment.Record()
		out := updatedRole{ID: r.ID, Role: r.Role, CustomRoleID: r.CustomRoleID, ProjectMembershipID: membershipID,
			IsTemporary: r.IsTemporary, TemporaryAccessStartTime: r.TemporaryAccessStartTime, TemporaryAccessEndTime: r.TemporaryAccessEndTime,
			CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
		if r.IsTemporary {
			out.TemporaryMode, out.TemporaryRange = &r.TemporaryMode, &r.TemporaryRange
		}
		result.Roles = append(result.Roles, out)
	}
	return result
}

func (h *Handler) registerRoleUpdate(r *route.Router) {
	route.Register(r, route.Route[updateReq, updateRes]{
		Method: http.MethodPatch, Path: "/{projectId}/memberships/{membershipId}", OperationID: "updateProjectMembership",
		Description: "Update project user membership", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *updateReq) (*updateRes, error) {
			return h.updateRoles(ctx, req.ProjectID, req.MembershipID, req.Body, true)
		},
	})
}

func (h *Handler) registerWorkspaceRoleUpdate(r *route.Router) {
	route.Register(r, route.Route[workspaceUpdateReq, updateRes]{
		Method: http.MethodPatch, Path: "/{workspaceId}/memberships/{membershipId}",
		Description: "Update project user membership", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *workspaceUpdateReq) (*updateRes, error) {
			return h.updateRoles(ctx, req.WorkspaceID, req.MembershipID, req.Body, false)
		},
	})
}
