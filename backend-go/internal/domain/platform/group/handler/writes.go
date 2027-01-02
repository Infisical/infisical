package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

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

type projectGroupMembershipRole struct {
	ID                       string     `json:"id"`
	Role                     string     `json:"role"`
	CustomRoleID             *string    `json:"customRoleId,omitempty"`
	CustomRoleName           *string    `json:"customRoleName,omitempty"`
	CustomRoleSlug           *string    `json:"customRoleSlug,omitempty"`
	IsTemporary              bool       `json:"isTemporary"`
	TemporaryMode            *string    `json:"temporaryMode,omitempty"`
	TemporaryRange           *string    `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime,omitempty"`
	TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime,omitempty"`
	CreatedAt                *time.Time `json:"createdAt,omitempty"`
	UpdatedAt                *time.Time `json:"updatedAt,omitempty"`
}

type createdGroupMembershipRes struct {
	GroupMembership struct {
		ID        uuid.UUID                    `json:"id"`
		ProjectID string                       `json:"projectId"`
		GroupID   uuid.UUID                    `json:"groupId"`
		Group     membershipGroup              `json:"group"`
		Roles     []projectGroupMembershipRole `json:"roles"`
		CreatedAt time.Time                    `json:"createdAt"`
		UpdatedAt time.Time                    `json:"updatedAt"`
	} `json:"groupMembership"`
}

type updatedGroupMembershipRole struct {
	ID                       uuid.UUID  `json:"id"`
	Role                     string     `json:"role"`
	ProjectMembershipID      uuid.UUID  `json:"projectMembershipId"`
	CustomRoleID             *uuid.UUID `json:"customRoleId,omitempty"`
	IsTemporary              bool       `json:"isTemporary"`
	TemporaryMode            *string    `json:"temporaryMode,omitempty"`
	TemporaryRange           *string    `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime,omitempty"`
	TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime,omitempty"`
	CreatedAt                time.Time  `json:"createdAt"`
	UpdatedAt                time.Time  `json:"updatedAt"`
}

type updatedGroupMembershipRes struct {
	Roles []updatedGroupMembershipRole `json:"roles"`
}

var groupWriteAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

// TODO(port): projects — project role boundaries and membership lifecycle writes.
func unportedProjectGroupWrite() error {
	return errutil.NotImplemented("Changing a project's group memberships is not available on this server yet")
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
		Handler: func(context.Context, *legacyCreateGroupMembershipReq) (*groupMembershipRowRes, error) {
			return nil, unportedProjectGroupWrite()
		},
	})
	route.Register(r, route.Route[legacyUpdateGroupMembershipReq, updatedGroupMembershipRes]{
		Method: http.MethodPatch, Path: "/{projectId}/groups/{groupId}", OperationID: v.updateID, Tags: tags,
		Description: update, Deprecated: v.deprecated, Auth: groupWriteAuth,
		Handler: func(context.Context, *legacyUpdateGroupMembershipReq) (*updatedGroupMembershipRes, error) {
			return nil, unportedProjectGroupWrite()
		},
	})
	route.Register(r, route.Route[projectGroupReq, groupMembershipRowRes]{
		Method: http.MethodDelete, Path: "/{projectId}/groups/{groupId}", OperationID: v.removeID, Tags: tags,
		Description: remove, Deprecated: v.deprecated, RateLimit: route.WriteLimit, Auth: groupWriteAuth,
		Handler: func(context.Context, *projectGroupReq) (*groupMembershipRowRes, error) {
			return nil, unportedProjectGroupWrite()
		},
	})
}

func (h *Handler) registerProjectGroupMembershipWrites(r *route.Router, tags []string) {
	const path = "/{projectId}/memberships/groups/{groupId}"
	route.Register(r, route.Route[createGroupMembershipReq, createdGroupMembershipRes]{
		Method: http.MethodPost, Path: path, OperationID: "createProjectGroupMembership", Tags: tags,
		Description: "Add a group from the organization to the project by creating a project group membership.",
		RateLimit:   route.WriteLimit, Auth: groupWriteAuth,
		Handler: func(context.Context, *createGroupMembershipReq) (*createdGroupMembershipRes, error) {
			return nil, unportedProjectGroupWrite()
		},
	})
	route.Register(r, route.Route[updateGroupMembershipReq, updatedGroupMembershipRes]{
		Method: http.MethodPatch, Path: path, OperationID: "updateProjectGroupMembership", Tags: tags,
		Description: "Update project group membership roles.", RateLimit: route.WriteLimit, Auth: groupWriteAuth,
		Handler: func(context.Context, *updateGroupMembershipReq) (*updatedGroupMembershipRes, error) {
			return nil, unportedProjectGroupWrite()
		},
	})
	route.Register(r, route.Route[projectGroupMembershipReq, groupMembershipRowRes]{
		Method: http.MethodDelete, Path: path, OperationID: "removeProjectGroupMembership", Tags: tags,
		Description: "Remove group from project.", RateLimit: route.WriteLimit, Auth: groupWriteAuth,
		Handler: func(context.Context, *projectGroupMembershipReq) (*groupMembershipRowRes, error) {
			return nil, unportedProjectGroupWrite()
		},
	})
}
