// Package handler declares the project user membership routes.
//
// Spec: backend/src/server/routes/v1/project-membership-router.ts,
// backend/src/server/routes/v1/deprecated-project-membership-router.ts and
// backend/src/server/routes/v2/deprecated-project-membership-router.ts.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type (
	memberUser struct {
		ID        uuid.UUID `json:"id"`
		Username  string    `json:"username"`
		Email     *string   `json:"email"`
		FirstName *string   `json:"firstName"`
		LastName  *string   `json:"lastName"`
	}
	memberRole struct {
		ID                       uuid.UUID  `json:"id"`
		Role                     string     `json:"role"`
		CustomRoleID             *uuid.UUID `json:"customRoleId"`
		CustomRoleName           *string    `json:"customRoleName"`
		CustomRoleSlug           *string    `json:"customRoleSlug"`
		IsTemporary              bool       `json:"isTemporary"`
		TemporaryMode            *string    `json:"temporaryMode"`
		TemporaryRange           *string    `json:"temporaryRange"`
		TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime"`
		TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime"`
	}
	membership struct {
		ID        uuid.UUID    `json:"id"`
		CreatedAt time.Time    `json:"createdAt"`
		UserID    uuid.UUID    `json:"userId"`
		ProjectID string       `json:"projectId"`
		User      memberUser   `json:"user"`
		Roles     []memberRole `json:"roles"`
	}
	listRes struct {
		Memberships []membership `json:"memberships"`
	}
	membershipRes struct {
		Membership membership `json:"membership"`
	}

	listReq struct {
		ProjectID string `path:"projectId" doc:"The ID of the project to get memberships from."`
	}
	getReq struct {
		ProjectID    string `path:"projectId" validate:"min=1" doc:"The ID of the project to get memberships from."`
		MembershipID string `path:"membershipId" validate:"min=1" doc:"The ID of the user's project membership."`
	}
	getByUserReq struct {
		ProjectID uuid.UUID `path:"projectId" doc:"The ID of the project to get the membership from."`
		UserID    uuid.UUID `path:"userId" doc:"The ID of the user to get the project membership of."`
	}
	availableUsersReq struct {
		ProjectID string `path:"projectId" validate:"min=1,max=64" doc:"The ID of the project to list available users for. Includes users who reach the project's organization through a group."`
	}
	availableUsersRes struct {
		Users []memberUser `json:"users"`
	}
	// membershipDetails is the membership without createdAt; its user carries the empty
	// publicKey the TS route still sends.
	membershipDetails struct {
		ID        uuid.UUID    `json:"id"`
		UserID    uuid.UUID    `json:"userId"`
		ProjectID string       `json:"projectId"`
		User      detailedUser `json:"user"`
		Roles     []memberRole `json:"roles"`
	}
	detailedUser struct {
		memberUser
		PublicKey string `json:"publicKey"`
	}
	detailsRes struct {
		Membership membershipDetails `json:"membership"`
	}
	detailsBody struct {
		Username string `json:"username" validate:"required" doc:"The username to get project membership of. Email is the default username."`
	}
	detailsReq struct {
		ProjectID string `path:"projectId" validate:"min=1" doc:"The ID of the project to get memberships from."`
		Body      detailsBody
	}
	workspaceDetailsReq struct {
		WorkspaceID string `path:"workspaceId" validate:"min=1" doc:"The ID of the project to get memberships from."`
		Body        detailsBody
	}
	// The /api/v1/workspace aliases name the project parameter workspaceId.
	workspaceListReq struct {
		WorkspaceID string `path:"workspaceId" doc:"The ID of the project to get memberships from."`
	}
	workspaceGetReq struct {
		WorkspaceID  string `path:"workspaceId" validate:"min=1" doc:"The ID of the project to get memberships from."`
		MembershipID string `path:"membershipId" validate:"min=1" doc:"The ID of the user's project membership."`
	}
)

// toMembership echoes the project ID of the request path, as the TS routes do.
func toMembership(m *models.Membership, projectID string) membership {
	wire := membership{
		ID: m.ID, CreatedAt: m.CreatedAt, UserID: m.User.ID, ProjectID: projectID,
		User: memberUser{
			ID: m.User.ID, Username: m.User.Username, Email: m.User.Email,
			FirstName: m.User.FirstName, LastName: m.User.LastName,
		},
		Roles: make([]memberRole, len(m.Roles)),
	}
	for i := range m.Roles {
		role := &m.Roles[i]
		wire.Roles[i] = memberRole{
			ID: role.ID, Role: role.Role, CustomRoleID: role.CustomRoleID, CustomRoleName: role.CustomRoleName,
			CustomRoleSlug: role.CustomRoleSlug, IsTemporary: role.IsTemporary, TemporaryMode: role.TemporaryMode,
			TemporaryRange: role.TemporaryRange, TemporaryAccessStartTime: role.TemporaryAccessStartTime,
			TemporaryAccessEndTime: role.TemporaryAccessEndTime,
		}
	}
	return wire
}

func (h *Handler) list(ctx context.Context, projectID string) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	memberships, err := h.svc.List(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	res := &listRes{Memberships: make([]membership, len(memberships))}
	for i := range memberships {
		res.Memberships[i] = toMembership(&memberships[i], projectID)
	}
	return res, nil
}

func (h *Handler) get(ctx context.Context, projectID, membershipID string) (*membershipRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	m, err := h.svc.GetByMembershipID(ctx, actor, projectID, membershipID)
	if err != nil {
		return nil, err
	}
	return &membershipRes{Membership: toMembership(m, projectID)}, nil
}

func (h *Handler) details(ctx context.Context, projectID, username string) (*detailsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	username = strings.TrimSpace(username)
	if username == "" {
		return nil, errutil.Invalid("String must contain at least 1 character(s)", "username")
	}
	m, err := h.svc.GetByUsername(ctx, actor, projectID, username)
	if err != nil {
		return nil, err
	}
	wire := toMembership(m, m.ProjectID)
	return &detailsRes{Membership: membershipDetails{
		ID: wire.ID, UserID: wire.UserID, ProjectID: wire.ProjectID, Roles: wire.Roles,
		User: detailedUser{memberUser: wire.User},
	}}, nil
}

var (
	tags        = []string{"Project Users"}
	listAuth    = route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	getAuth     = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	writeAuth   = route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeIdentityAccessToken)
	sessionAuth = route.Auth(auth.AuthModeJWT)
	browserAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
)

// unported is one route of the TS routers that this server does not serve yet.
type unported struct {
	method, path, operationID string
	limit                     route.RateLimit
	auth                      route.AuthSpec
	hidden                    bool
}

// registerUnported declares the routes so that clients get a 501 naming the gap instead of a 404.
func registerUnported(r *route.Router, routes []unported) {
	for _, u := range routes {
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: u.method, Path: u.path, OperationID: u.operationID, Tags: tags, Hidden: u.hidden,
			RateLimit: u.limit, Auth: u.auth,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
				return nil, errutil.NotImplemented("This project membership operation is not available on this server yet")
			},
		})
	}
}

// Register mounts the routes under /api/v1/projects.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/{projectId}/memberships", OperationID: "listProjectMemberships", Tags: tags,
		Description: "Return project user memberships", RateLimit: route.ReadLimit, Auth: listAuth,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			return h.list(ctx, strings.TrimSpace(req.ProjectID))
		},
	})
	route.Register(r, route.Route[getReq, membershipRes]{
		Method: http.MethodGet, Path: "/{projectId}/memberships/{membershipId}", OperationID: "getProjectMembership", Tags: tags,
		Description: "Return project user membership", RateLimit: route.ReadLimit, Auth: getAuth,
		Handler: func(ctx context.Context, req *getReq) (*membershipRes, error) {
			return h.get(ctx, strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.MembershipID))
		},
	})
	route.Register(r, route.Route[getByUserReq, membershipRes]{
		Method: http.MethodGet, Path: "/{projectId}/user/{userId}/membership", OperationID: "getProjectMembershipByUserId", Tags: tags,
		Description: "Return a project user's membership by user ID", RateLimit: route.ReadLimit, Auth: getAuth,
		Handler: func(ctx context.Context, req *getByUserReq) (*membershipRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			m, err := h.svc.GetByUserID(ctx, actor, req.ProjectID.String(), req.UserID)
			if err != nil {
				return nil, err
			}
			return &membershipRes{Membership: toMembership(m, req.ProjectID.String())}, nil
		},
	})

	route.Register(r, route.Route[detailsReq, detailsRes]{
		Method: http.MethodPost, Path: "/{projectId}/memberships/details", OperationID: "getProjectMembershipByUsername", Tags: tags,
		Description: "Return project user memberships", RateLimit: route.ReadLimit, Auth: listAuth,
		Handler: func(ctx context.Context, req *detailsReq) (*detailsRes, error) {
			return h.details(ctx, strings.TrimSpace(req.ProjectID), req.Body.Username)
		},
	})
	route.Register(r, route.Route[availableUsersReq, availableUsersRes]{
		Method: http.MethodGet, Path: "/{projectId}/memberships/available-users", OperationID: "listAvailableProjectUsers", Tags: tags,
		Description: "List organization users who can be added to the project", RateLimit: route.ReadLimit, Auth: browserAuth,
		Handler: func(ctx context.Context, req *availableUsersReq) (*availableUsersRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			users, err := h.svc.ListAvailableUsers(ctx, actor, strings.TrimSpace(req.ProjectID))
			if err != nil {
				return nil, err
			}
			res := &availableUsersRes{Users: make([]memberUser, len(users))}
			for i, u := range users {
				res.Users[i] = memberUser{ID: u.ID, Username: u.Username, Email: u.Email, FirstName: u.FirstName, LastName: u.LastName}
			}
			return res, nil
		},
	})

	// TODO(port): memberships-groups — membership writes, the permission audit
	// and leaving a project. The folder access routes belong to the secrets folder permission
	// service.
	const member, folderAccess = "/{projectId}/memberships/{membershipId}", "/{projectId}/users/{userId}/secret-folder-access"
	registerUnported(r, []unported{
		{http.MethodGet, member + "/permissions/audit", "getProjectMembershipPermissionAudit", route.ReadLimit, getAuth, true},
		{http.MethodPost, "/{projectId}/memberships", "inviteProjectMembers", route.WriteLimit, writeAuth, false},
		{http.MethodPatch, member, "updateProjectMembership", route.WriteLimit, writeAuth, false},
		{http.MethodDelete, "/{projectId}/memberships", "removeProjectMembers", route.WriteLimit, writeAuth, false},
		{http.MethodDelete, member, "deleteProjectMembership", route.WriteLimit, writeAuth, false},
		{http.MethodDelete, "/{projectId}/leave", "leaveProject", route.WriteLimit, sessionAuth, false},
		{http.MethodPost, folderAccess, "createUserFolderAccess", route.WriteLimit, sessionAuth, true},
		{http.MethodPatch, folderAccess, "updateUserFolderAccess", route.WriteLimit, sessionAuth, true},
		{http.MethodDelete, folderAccess, "deleteUserFolderAccess", route.WriteLimit, sessionAuth, true},
		{http.MethodGet, folderAccess, "listUserFolderAccess", route.ReadLimit, sessionAuth, true},
		{http.MethodGet, "/{projectId}/secret-folder-access/users", "listFolderAccessUsers", route.ReadLimit, sessionAuth, true},
	})
}

// RegisterWorkspaceV1 mounts the deprecated aliases under /api/v1/workspace. They declare no
// operationId.
func (h *Handler) RegisterWorkspaceV1(r *route.Router) {
	route.Register(r, route.Route[workspaceListReq, listRes]{
		Method: http.MethodGet, Path: "/{workspaceId}/memberships", Tags: tags,
		Description: "Return project user memberships", RateLimit: route.ReadLimit, Auth: listAuth,
		Handler: func(ctx context.Context, req *workspaceListReq) (*listRes, error) {
			return h.list(ctx, strings.TrimSpace(req.WorkspaceID))
		},
	})
	route.Register(r, route.Route[workspaceGetReq, membershipRes]{
		Method: http.MethodGet, Path: "/{workspaceId}/memberships/{membershipId}", Tags: tags,
		Description: "Return project user membership", RateLimit: route.ReadLimit, Auth: getAuth,
		Handler: func(ctx context.Context, req *workspaceGetReq) (*membershipRes, error) {
			return h.get(ctx, strings.TrimSpace(req.WorkspaceID), strings.TrimSpace(req.MembershipID))
		},
	})

	route.Register(r, route.Route[workspaceDetailsReq, detailsRes]{
		Method: http.MethodPost, Path: "/{workspaceId}/memberships/details", Tags: tags,
		Description: "Return project user memberships", RateLimit: route.ReadLimit, Auth: listAuth,
		Handler: func(ctx context.Context, req *workspaceDetailsReq) (*detailsRes, error) {
			return h.details(ctx, strings.TrimSpace(req.WorkspaceID), req.Body.Username)
		},
	})

	const member = "/{workspaceId}/memberships/{membershipId}"
	registerUnported(r, []unported{
		{http.MethodPost, "/{workspaceId}/memberships", "", route.WriteLimit, writeAuth, false},
		{http.MethodPatch, member, "", route.WriteLimit, writeAuth, false},
		{http.MethodDelete, member, "", route.WriteLimit, writeAuth, false},
	})
}

// RegisterWorkspaceV2 mounts the deprecated write aliases under /api/v2/workspace.
func (h *Handler) RegisterWorkspaceV2(r *route.Router) {
	registerUnported(r, []unported{
		{http.MethodPost, "/{projectId}/memberships", "", route.WriteLimit, writeAuth, false},
		{http.MethodDelete, "/{projectId}/memberships", "", route.WriteLimit, writeAuth, false},
	})
}
