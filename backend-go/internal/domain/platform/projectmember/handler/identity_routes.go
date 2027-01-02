package handler

import (
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// The identity membership and identity additional privilege routers are declared here so that
// their paths answer 501 instead of 404 until they are ported.
//
// Spec: backend/src/server/routes/v1/identity-project-membership-router.ts,
// identity-org-membership-router.ts, deprecated-identity-project-membership-router.ts,
// backend/src/server/routes/v2/deprecated-identity-project-router.ts and
// backend/src/ee/routes/v1/identity-project-additional-privilege-router.ts.
//
// TODO(port): memberships-groups — identity membership deletes and the identity permission
// audit; the project management domain owns the identity membership and privilege services, and
// the secrets folder permission service owns the folder access routes.

var identityWriteAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

// RegisterIdentityMemberships mounts under /api/v1/projects.
func (h *Handler) RegisterIdentityMemberships(r *route.Router) {
	const identity = "/{projectId}/memberships/identities/{identityId}"
	registerUnported(r, []unported{
		{http.MethodDelete, identity, "deleteProjectIdentityMembership", route.WriteLimit, identityWriteAuth, false},
		{http.MethodGet, identity + "/permissions/audit", "", route.ReadLimit, getAuth, true},
		{http.MethodPost, identity + "/secret-folder-access", "createIdentityFolderAccess", route.WriteLimit, sessionAuth, true},
		{http.MethodPatch, identity + "/secret-folder-access", "updateIdentityFolderAccess", route.WriteLimit, sessionAuth, true},
		{http.MethodDelete, identity + "/secret-folder-access", "deleteIdentityFolderAccess", route.WriteLimit, sessionAuth, true},
		{http.MethodGet, identity + "/secret-folder-access", "listIdentityFolderAccess", route.ReadLimit, sessionAuth, true},
		{http.MethodGet, "/{projectId}/memberships/secret-folder-access/identities", "listFolderAccessIdentities", route.ReadLimit, sessionAuth, true},
	})
	registerDeprecatedIdentityMemberships(r)
}

// RegisterDeprecatedIdentityMemberships mounts the /api/v2/workspace copies.
func (h *Handler) RegisterDeprecatedIdentityMemberships(r *route.Router) {
	registerDeprecatedIdentityMemberships(r)
}

// registerDeprecatedIdentityMemberships declares the /identity-memberships routes, which are
// the same under /api/v1/projects and /api/v2/workspace and carry no operationId.
func registerDeprecatedIdentityMemberships(r *route.Router) {
	const identity = "/{projectId}/identity-memberships/{identityId}"
	registerUnported(r, []unported{
		{http.MethodPost, identity, "", route.WriteLimit, identityWriteAuth, false},
		{http.MethodPatch, identity, "", route.WriteLimit, identityWriteAuth, false},
		{http.MethodDelete, identity, "", route.WriteLimit, identityWriteAuth, false},
		{http.MethodGet, "/{projectId}/identity-memberships", "", route.ReadLimit, getAuth, false},
		{http.MethodGet, identity, "", route.ReadLimit, getAuth, false},
		{http.MethodGet, "/identity-memberships/{identityMembershipId}", "", route.ReadLimit, getAuth, false},
	})
}

// RegisterOrganizationIdentityMemberships mounts under /api/v1/organization.
func (h *Handler) RegisterOrganizationIdentityMemberships(r *route.Router) {
	registerUnported(r, []unported{
		{http.MethodDelete, "/identity-memberships/{identityId}", "deleteOrganizationIdentityMembership", route.WriteLimit, identityWriteAuth, false},
	})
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
