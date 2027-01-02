package handler

import (
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var identityWriteAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

// RegisterIdentityMemberships mounts under /api/v1/projects.
func (h *Handler) RegisterIdentityMemberships(r *route.Router) {
	const identity = "/{projectId}/memberships/identities/{identityId}"
	h.registerIdentityDelete(r, identity, "deleteProjectIdentityMembership")
	h.registerIdentityReads(r, true)
	h.registerLegacyIdentityWrites(r)
}

// RegisterDeprecatedIdentityMemberships mounts the /api/v2/workspace copies.
func (h *Handler) RegisterDeprecatedIdentityMemberships(r *route.Router) {
	h.registerIdentityReads(r, false)
	h.registerLegacyIdentityWrites(r)
}
