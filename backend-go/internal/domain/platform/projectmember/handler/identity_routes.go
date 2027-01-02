package handler

import (
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var identityWriteAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

// RegisterIdentityMemberships mounts under /api/v1/projects.
func (h *Handler) RegisterIdentityMemberships(r *route.Router) {
	const identity = "/{projectId}/memberships/identities/{identityId}"
	h.registerIdentityDelete(r, identity, "deleteProjectIdentityMembership")
	registerUnported(r, []unported{
		{http.MethodGet, identity + "/permissions/audit", "", route.ReadLimit, getAuth, true},
		{http.MethodPost, identity + "/secret-folder-access", "createIdentityFolderAccess", route.WriteLimit, sessionAuth, true},
		{http.MethodPatch, identity + "/secret-folder-access", "updateIdentityFolderAccess", route.WriteLimit, sessionAuth, true},
		{http.MethodDelete, identity + "/secret-folder-access", "deleteIdentityFolderAccess", route.WriteLimit, sessionAuth, true},
		{http.MethodGet, identity + "/secret-folder-access", "listIdentityFolderAccess", route.ReadLimit, sessionAuth, true},
		{http.MethodGet, "/{projectId}/memberships/secret-folder-access/identities", "listFolderAccessIdentities", route.ReadLimit, sessionAuth, true},
	})
	h.registerIdentityReads(r, true)
	h.registerLegacyIdentityWrites(r)
}

// RegisterDeprecatedIdentityMemberships mounts the /api/v2/workspace copies.
func (h *Handler) RegisterDeprecatedIdentityMemberships(r *route.Router) {
	h.registerIdentityReads(r, false)
	h.registerLegacyIdentityWrites(r)
}

// RegisterIdentityPrivileges mounts under /api/v1/additional-privilege/identity.
func (h *Handler) RegisterIdentityPrivileges(r *route.Router) {
	registerUnported(r, []unported{
		{http.MethodPost, "/permanent", "createIdentityProjectPermanentPrivilegeV1", route.WriteLimit, identityWriteAuth, false},
		{http.MethodPost, "/temporary", "createIdentityProjectTemporaryPrivilegeV1", route.WriteLimit, identityWriteAuth, false},
		{http.MethodPatch, "/", "updateIdentityProjectAdditionalPrivilegeV1", route.WriteLimit, identityWriteAuth, false},
		{http.MethodDelete, "/", "deleteIdentityProjectAdditionalPrivilegeV1", route.WriteLimit, identityWriteAuth, false},
		{http.MethodGet, "/{privilegeSlug}", "getIdentityProjectAdditionalPrivilegeBySlugV1", route.ReadLimit, getAuth, false},
		{http.MethodGet, "/", "listIdentityProjectAdditionalPrivilegesV1", route.ReadLimit, getAuth, false},
	})
}
