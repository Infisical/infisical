// Package handler lists the PAM resource roles. They are fixed, so the route needs no service.
// Spec: backend/src/ee/routes/v1/pam-routers/pam-resource-role-router.ts.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/pam/permission/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Role struct {
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	IsDefault   bool   `json:"isDefault"`
	Description string `json:"description"`
}

type rolesRes struct {
	Roles []Role `json:"roles"`
}

func roleDetails(role models.ResourceRole) (name, description string) {
	switch role {
	case models.ResourceRoleAdmin:
		return "Admin", "Full control of accounts, folders, sessions, and memberships"
	case models.ResourceRoleOperator:
		return "Operator", "Launch sessions and view account credentials"
	case models.ResourceRoleConnector:
		return "Connector", "Launch sessions and request access to gated accounts; cannot view credentials or session history"
	case models.ResourceRoleAuditor:
		return "Auditor", "View audit logs and session recordings; no access changes"
	}
	return string(role), ""
}

func Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, rolesRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listPamResourceRoles", Tags: []string{"PAM Roles"}, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(context.Context, *route.Empty) (*rolesRes, error) {
			res := &rolesRes{Roles: make([]Role, len(models.ResourceRoles))}
			for i, role := range models.ResourceRoles {
				name, description := roleDetails(role)
				res.Roles[i] = Role{Slug: string(role), Name: name, IsDefault: true, Description: description}
			}
			return res, nil
		},
	})
}
