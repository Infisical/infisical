package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/serveradmin/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type IdentityConsole interface {
	Search(ctx context.Context, term string, offset, limit int) ([]service.AdminConsoleIdentity, int, error)
	RevokeSuperAdminAccess(ctx context.Context, identityID string) (*service.AdminConsoleIdentity, error)
}

type IdentitiesHandler struct{ identities IdentityConsole }

func NewIdentities(identities IdentityConsole) *IdentitiesHandler {
	return &IdentitiesHandler{identities: identities}
}

type listIdentitiesReq struct {
	SearchTerm string `query:"searchTerm" default:""`
	Offset     int    `query:"offset" default:"0"`
	Limit      int    `query:"limit" default:"20" validate:"max=100"`
}

type listedIdentity struct {
	Name            string `json:"name"`
	ID              string `json:"id"`
	IsInstanceAdmin bool   `json:"isInstanceAdmin"`
}

type listIdentitiesRes struct {
	Identities []listedIdentity `json:"identities"`
	Total      int              `json:"total"`
}

type revokeSuperAdminReq struct {
	IdentityID string `path:"identityId"`
}

type revokedIdentity struct {
	Name string `json:"name"`
	ID   string `json:"id"`
}

type revokeSuperAdminRes struct {
	Identity revokedIdentity `json:"identity"`
}

var adminConsoleAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

func (h *IdentitiesHandler) Register(r *route.Router) {
	route.Register(r, route.Route[listIdentitiesReq, listIdentitiesRes]{
		Method: http.MethodGet, Path: "/identity-management/identities",
		OperationID: "listAdminIdentities", RateLimit: route.ReadLimit, Auth: adminConsoleAuth,
		Handler: h.list,
	})
	route.Register(r, route.Route[revokeSuperAdminReq, revokeSuperAdminRes]{
		Method: http.MethodDelete, Path: "/identity-management/identities/{identityId}/super-admin-access",
		OperationID: "revokeIdentitySuperAdminAccess", RateLimit: route.WriteLimit, Auth: adminConsoleAuth,
		Handler: h.revokeSuperAdmin,
	})
}

func (h *IdentitiesHandler) list(ctx context.Context, req *listIdentitiesReq) (*listIdentitiesRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	found, total, err := h.identities.Search(ctx, req.SearchTerm, req.Offset, req.Limit)
	if err != nil {
		return nil, err
	}
	identities := make([]listedIdentity, len(found))
	for i, identity := range found {
		identities[i] = listedIdentity{Name: identity.Name, ID: identity.ID, IsInstanceAdmin: identity.IsInstanceAdmin}
	}
	return &listIdentitiesRes{Identities: identities, Total: total}, nil
}

func (h *IdentitiesHandler) revokeSuperAdmin(ctx context.Context, req *revokeSuperAdminReq) (*revokeSuperAdminRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	identity, err := h.identities.RevokeSuperAdminAccess(ctx, req.IdentityID)
	if err != nil {
		return nil, err
	}
	return &revokeSuperAdminRes{Identity: revokedIdentity{Name: identity.Name, ID: identity.ID}}, nil
}
