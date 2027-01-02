package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/useraccount/service"
	"github.com/infisical/api/internal/domain/platform/useraccount/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type ServerAdminHandler struct{ svc *service.ServerAdmins }

func NewServerAdmin(svc *service.ServerAdmins) *ServerAdminHandler {
	return &ServerAdminHandler{svc: svc}
}

type (
	listAdminUsersReq struct {
		SearchTerm string `query:"searchTerm" default:""`
		Offset     int    `query:"offset" default:"0"`
		Limit      int    `query:"limit" default:"20" validate:"max=100"`
		AdminsOnly string `query:"adminsOnly" default:"false"`
	}
	serverAdminUser struct {
		SanitizedUser
		SuperAdmin *bool `json:"superAdmin"`
	}
	listAdminUsersRes struct {
		Users []serverAdminUser `json:"users"`
		Total int               `json:"total"`
	}
	adminAccessReq struct {
		UserID string `path:"userId"`
	}
	revokeAdminAccessRes struct {
		User SanitizedUser `json:"user"`
	}
)

func requireServerAdmin(ctx context.Context) error {
	caller, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return err
	}
	return auth.RequireSuperAdmin(caller)
}

// Register mounts the user management routes of /api/v1/admin.
func (h *ServerAdminHandler) Register(r *route.Router) {
	adminAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[listAdminUsersReq, listAdminUsersRes]{
		Method: http.MethodGet, Path: "/user-management/users", OperationID: "listAdminUsers",
		RateLimit: route.ReadLimit, Auth: adminAuth,
		Handler: func(ctx context.Context, req *listAdminUsersReq) (*listAdminUsersRes, error) {
			if err := requireServerAdmin(ctx); err != nil {
				return nil, err
			}
			users, total, err := h.svc.ListUsers(ctx, store.ServerAdminUserFilter{
				Limit: req.Limit, Offset: req.Offset, SearchTerm: req.SearchTerm, AdminsOnly: req.AdminsOnly == "true",
			})
			if err != nil {
				return nil, err
			}
			res := &listAdminUsersRes{Users: make([]serverAdminUser, len(users)), Total: total}
			for i, user := range users {
				res.Users[i] = serverAdminUser{SanitizedUser: ToSanitizedUser(user), SuperAdmin: user.Record().SuperAdmin}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[adminAccessReq, route.Empty]{
		Method: http.MethodPatch, Path: "/user-management/users/{userId}/admin-access", OperationID: "grantAdminAccessToUser",
		RateLimit: route.WriteLimit, Auth: adminAuth,
		Handler: func(ctx context.Context, req *adminAccessReq) (*route.Empty, error) {
			if err := requireServerAdmin(ctx); err != nil {
				return nil, err
			}
			return &route.Empty{}, h.svc.Grant(ctx, req.UserID)
		},
	})

	route.Register(r, route.Route[adminAccessReq, revokeAdminAccessRes]{
		Method: http.MethodDelete, Path: "/user-management/users/{userId}/admin-access", OperationID: "revokeAdminAccessFromUser",
		RateLimit: route.WriteLimit, Auth: adminAuth,
		Handler: func(ctx context.Context, req *adminAccessReq) (*revokeAdminAccessRes, error) {
			if err := requireServerAdmin(ctx); err != nil {
				return nil, err
			}
			user, err := h.svc.Revoke(ctx, req.UserID)
			if err != nil {
				return nil, err
			}
			return &revokeAdminAccessRes{User: ToSanitizedUser(user)}, nil
		},
	})
}
