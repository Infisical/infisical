package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Spec: backend/src/server/routes/v1/group-project-router.ts,
// backend/src/server/routes/v2/deprecated-group-project-router.ts and
// backend/src/server/routes/v1/project-group-memberships-router.ts.

type (
	// membershipRole omits createdAt and updatedAt on the deprecated routes, whose response
	// schema does not declare them.
	membershipRole struct {
		ID                       uuid.UUID  `json:"id"`
		Role                     string     `json:"role"`
		CustomRoleName           *string    `json:"customRoleName"`
		CustomRoleSlug           *string    `json:"customRoleSlug"`
		IsTemporary              bool       `json:"isTemporary"`
		TemporaryMode            *string    `json:"temporaryMode"`
		TemporaryRange           *string    `json:"temporaryRange"`
		TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime"`
		TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime"`
		CreatedAt                *time.Time `json:"createdAt,omitempty"`
		UpdatedAt                *time.Time `json:"updatedAt,omitempty"`
	}
	membershipGroup struct {
		ID    uuid.UUID  `json:"id"`
		Name  string     `json:"name"`
		Slug  string     `json:"slug"`
		OrgID *uuid.UUID `json:"orgId,omitempty"`
	}
	// groupMembership carries projectId only on the /memberships/groups routes.
	groupMembership struct {
		ID        uuid.UUID        `json:"id"`
		GroupID   uuid.UUID        `json:"groupId"`
		ProjectID *string          `json:"projectId,omitempty"`
		Group     membershipGroup  `json:"group"`
		Roles     []membershipRole `json:"roles"`
		CreatedAt time.Time        `json:"createdAt"`
		UpdatedAt time.Time        `json:"updatedAt"`
	}

	projectReq struct {
		ProjectID string `path:"projectId" doc:"The ID of the project to list groups for."`
	}
	projectGroupReq struct {
		ProjectID string `path:"projectId"`
		GroupID   string `path:"groupId"`
	}
	projectGroupMembershipReq struct {
		ProjectID string    `path:"projectId"`
		GroupID   uuid.UUID `path:"groupId"`
	}
	listGroupMembershipsRes struct {
		GroupMemberships []groupMembership `json:"groupMemberships"`
	}
	groupMembershipRes struct {
		GroupMembership groupMembership `json:"groupMembership"`
	}

	listProjectGroupUsersReq struct {
		ProjectID string  `path:"projectId" doc:"The ID of the project to list users for."`
		GroupID   string  `path:"groupId" doc:"The ID of the group to list users for."`
		Offset    int     `query:"offset" default:"0" validate:"min=0,max=100" doc:"The offset to start from. If you enter 10, it will start from the 10th user."`
		Limit     int     `query:"limit" default:"10" validate:"min=1,max=100" doc:"The number of users to return."`
		Username  *string `query:"username" doc:"The username to search for."`
		Search    *string `query:"search" doc:"The text string that user email or name will be filtered by."`
		Filter    *string `query:"filter" validate:"omitempty,oneof=existingMembers nonMembers" enum:"existingMembers,nonMembers" doc:"Whether to filter the list of returned users. 'existingMembers' will only return existing users in the group, 'nonMembers' will only return users not in the group, undefined will return all users in the organization."`
	}
)

// membershipShape says which optional keys a route's response schema keeps.
type membershipShape struct {
	groupOrgID     bool
	projectID      bool
	roleTimestamps bool
}

var (
	legacyShape         = membershipShape{}
	legacyListShape     = membershipShape{groupOrgID: true}
	membershipsAPIShape = membershipShape{groupOrgID: true, projectID: true, roleTimestamps: true}
)

func toGroupMembership(m *models.ProjectMembership, shape membershipShape) groupMembership {
	wire := groupMembership{
		ID: m.ID, GroupID: m.Group.ID, CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt,
		Group: membershipGroup{ID: m.Group.ID, Name: m.Group.Name, Slug: m.Group.Slug},
		Roles: make([]membershipRole, len(m.Roles)),
	}
	if shape.groupOrgID {
		wire.Group.OrgID = &m.Group.OwnerOrgID
	}
	if shape.projectID {
		wire.ProjectID = &m.ProjectID
	}
	for i := range m.Roles {
		role := &m.Roles[i]
		wire.Roles[i] = membershipRole{
			ID: role.ID, Role: role.Role, CustomRoleName: role.CustomRoleName, CustomRoleSlug: role.CustomRoleSlug,
			IsTemporary: role.IsTemporary, TemporaryMode: role.TemporaryMode, TemporaryRange: role.TemporaryRange,
			TemporaryAccessStartTime: role.TemporaryAccessStartTime, TemporaryAccessEndTime: role.TemporaryAccessEndTime,
		}
		if shape.roleTimestamps {
			wire.Roles[i].CreatedAt, wire.Roles[i].UpdatedAt = &role.CreatedAt, &role.UpdatedAt
		}
	}
	return wire
}

func (h *Handler) listMemberships(ctx context.Context, projectID string, shape membershipShape) (*listGroupMembershipsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	memberships, err := h.svc.ListProjectMemberships(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	res := &listGroupMembershipsRes{GroupMemberships: make([]groupMembership, len(memberships))}
	for i := range memberships {
		res.GroupMemberships[i] = toGroupMembership(&memberships[i], shape)
	}
	return res, nil
}

func (h *Handler) getMembership(ctx context.Context, projectID, groupID string, shape membershipShape) (*groupMembershipRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	membership, err := h.svc.GetProjectMembership(ctx, actor, projectID, groupID)
	if err != nil {
		return nil, err
	}
	return &groupMembershipRes{GroupMembership: toGroupMembership(membership, shape)}, nil
}

func (h *Handler) listProjectGroupUsers(ctx context.Context, req *listProjectGroupUsersReq) (*listUsersRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	users, total, err := h.svc.ListProjectGroupUsers(ctx, actor, &service.ListProjectGroupUsersInput{
		ProjectID: req.ProjectID, GroupID: req.GroupID, Offset: req.Offset, Limit: req.Limit,
		Username: value(req.Username), Search: value(req.Search), Filter: models.UserFilter(value(req.Filter)),
	})
	if err != nil {
		return nil, err
	}
	res := &listUsersRes{Users: make([]groupUser, len(users)), TotalCount: total}
	for i, u := range users {
		res.Users[i] = groupUser{
			ID: u.ID, Email: u.Email, Username: u.Username, FirstName: u.FirstName, LastName: u.LastName,
			IsPartOfGroup: u.IsPartOfGroup, JoinedGroupAt: u.JoinedGroupAt,
		}
	}
	return res, nil
}

// trimUserSearch applies the Zod `.trim()` of username and search, and the username length cap.
func trimUserSearch(_ context.Context, req *listProjectGroupUsersReq) error {
	for _, field := range []**string{&req.Username, &req.Search} {
		if *field != nil {
			trimmed := strings.TrimSpace(**field)
			*field = &trimmed
		}
	}
	if len(value(req.Username)) > 255 {
		return errutil.Invalid("String must contain at most 255 character(s)", "username")
	}
	return nil
}

// projectGroupRoutes names what differs between /api/v1/projects and its /api/v2/workspace
// alias: the v2 routes declare no operationId and are not marked deprecated.
type projectGroupRoutes struct {
	listID, getID, usersID          string
	listDescription, getDescription string
	usersDescription                string
	deprecated, usersHidden         bool
	listShape                       membershipShape
	addID, updateID, removeID       string
}

// RegisterProjects mounts the group membership routes and their deprecated /groups form under
// /api/v1/projects.
func (h *Handler) RegisterProjects(r *route.Router) {
	h.registerProjectMemberships(r)
	h.registerProjectGroups(r, &projectGroupRoutes{
		listID: "listProjectGroups", getID: "getProjectGroup", usersID: "listProjectGroupUsers",
		listDescription:  "Deprecated: Use GET /api/v1/projects/:projectId/memberships/groups instead. Return list of groups in project.",
		getDescription:   "Deprecated: Use GET /api/v1/projects/:projectId/memberships/groups/:groupId instead. Return project group.",
		usersDescription: "Return project group users (Deprecated: Use /api/v1/groups/{id}/users instead)",
		deprecated:       true, usersHidden: true, listShape: legacyListShape,
		addID: "addGroupToProject", updateID: "updateProjectGroup", removeID: "removeGroupFromProject",
	})
}

// RegisterDeprecatedProjects mounts the same routes under /api/v2/workspace.
func (h *Handler) RegisterDeprecatedProjects(r *route.Router) {
	h.registerProjectGroups(r, &projectGroupRoutes{
		listDescription: "Return list of groups in project", getDescription: "Return project group",
		usersDescription: "Return project group users", listShape: legacyShape,
	})
}

func (h *Handler) registerProjectGroups(r *route.Router, v *projectGroupRoutes) {
	tags := []string{"Project Groups"}

	route.Register(r, route.Route[projectReq, listGroupMembershipsRes]{
		Method: http.MethodGet, Path: "/{projectId}/groups", OperationID: v.listID, Tags: tags,
		Description: v.listDescription, Deprecated: v.deprecated, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *projectReq) (*listGroupMembershipsRes, error) {
			return h.listMemberships(ctx, strings.TrimSpace(req.ProjectID), v.listShape)
		},
	})
	route.Register(r, route.Route[projectGroupReq, groupMembershipRes]{
		Method: http.MethodGet, Path: "/{projectId}/groups/{groupId}", OperationID: v.getID, Tags: tags,
		Description: v.getDescription, Deprecated: v.deprecated, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *projectGroupReq) (*groupMembershipRes, error) {
			return h.getMembership(ctx, strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.GroupID), legacyShape)
		},
	})
	route.Register(r, route.Route[listProjectGroupUsersReq, listUsersRes]{
		Method: http.MethodGet, Path: "/{projectId}/groups/{groupId}/users", OperationID: v.usersID, Tags: tags,
		Description: v.usersDescription, Deprecated: v.deprecated, Hidden: v.usersHidden,
		RateLimit: route.ReadLimit, Auth: readAuth, Validate: trimUserSearch,
		Handler: func(ctx context.Context, req *listProjectGroupUsersReq) (*listUsersRes, error) {
			req.ProjectID, req.GroupID = strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.GroupID)
			return h.listProjectGroupUsers(ctx, req)
		},
	})

	// TODO(port): projects — adding, updating and removing a project group membership needs the
	// project membership service (role assignment checks, privilege boundary, membership writes).
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	unported := func(context.Context, *projectGroupReq) (*route.Empty, error) {
		return nil, errutil.NotImplemented("Changing a project's group memberships is not available on this server yet")
	}
	route.Register(r, route.Route[projectGroupReq, route.Empty]{
		Method: http.MethodPatch, Path: "/{projectId}/groups/{groupId}", OperationID: v.updateID, Tags: tags,
		Deprecated: v.deprecated, RateLimit: route.WriteLimit, Auth: writeAuth, Handler: unported,
	})
	route.Register(r, route.Route[projectGroupReq, route.Empty]{
		Method: http.MethodDelete, Path: "/{projectId}/groups/{groupId}", OperationID: v.removeID, Tags: tags,
		Deprecated: v.deprecated, RateLimit: route.WriteLimit, Auth: writeAuth, Handler: unported,
	})
	route.Register(r, route.Route[projectGroupReq, route.Empty]{
		Method: http.MethodPost, Path: "/{projectId}/groups/{groupId}", OperationID: v.addID, Tags: tags,
		Deprecated: v.deprecated, RateLimit: route.WriteLimit, Auth: writeAuth, Handler: unported,
	})
}

// registerProjectMemberships declares the group membership routes relative to /api/v1/projects.
// They are not mounted as a sub-router of /{projectId}/memberships: chi would route every path
// under that prefix to it, hiding the user membership routes of the projectmember capability.
func (h *Handler) registerProjectMemberships(r *route.Router) {
	tags := []string{"Project Groups"}

	route.Register(r, route.Route[projectReq, listGroupMembershipsRes]{
		Method: http.MethodGet, Path: "/{projectId}/memberships/groups", OperationID: "listProjectGroupMemberships", Tags: tags,
		Description: "List project group memberships.", RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *projectReq) (*listGroupMembershipsRes, error) {
			return h.listMemberships(ctx, strings.TrimSpace(req.ProjectID), membershipsAPIShape)
		},
	})
	route.Register(r, route.Route[projectGroupMembershipReq, groupMembershipRes]{
		Method: http.MethodGet, Path: "/{projectId}/memberships/groups/{groupId}", OperationID: "getProjectGroupMembership", Tags: tags,
		Description: "Get project group membership by group ID.", RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *projectGroupMembershipReq) (*groupMembershipRes, error) {
			return h.getMembership(ctx, strings.TrimSpace(req.ProjectID), req.GroupID.String(), membershipsAPIShape)
		},
	})

	// TODO(port): projects — see registerProjectGroups.
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	unported := func(context.Context, *projectGroupMembershipReq) (*route.Empty, error) {
		return nil, errutil.NotImplemented("Changing a project's group memberships is not available on this server yet")
	}
	for method, operationID := range map[string]string{
		http.MethodPost: "createProjectGroupMembership", http.MethodPatch: "updateProjectGroupMembership",
		http.MethodDelete: "removeProjectGroupMembership",
	} {
		route.Register(r, route.Route[projectGroupMembershipReq, route.Empty]{
			Method: method, Path: "/{projectId}/memberships/groups/{groupId}", OperationID: operationID, Tags: tags,
			RateLimit: route.WriteLimit, Auth: writeAuth, Handler: unported,
		})
	}
}
