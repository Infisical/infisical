package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// pendingRoute is an Agent Vault route whose service is not ported yet. It answers 501 so a client never mistakes
// it for success.
type pendingRoute struct {
	method, path, operationID string
	rateLimit                 route.RateLimit
	auth                      route.AuthSpec
	hidden                    bool
}

var (
	jwtOnly        = route.Auth(auth.AuthModeJWT)
	userOrIdentity = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	withOAuth      = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

// TODO(port): agent-vault-core — access bundles, grants, members, delegations, services, personal values, skills
// and variables. Paths are relative to /api/v1/agent-vault.
var pendingRoutes = []pendingRoute{
	{http.MethodGet, "/access-bundles", "listAgentVaultAccessBundles", route.ReadLimit, withOAuth, false},
	{http.MethodPost, "/access-bundles", "createAgentVaultAccessBundle", route.WriteLimit, withOAuth, false},
	{http.MethodGet, "/access-bundles/{accessBundleId}", "getAgentVaultAccessBundle", route.ReadLimit, withOAuth, false},
	{http.MethodPatch, "/access-bundles/{accessBundleId}", "updateAgentVaultAccessBundle", route.WriteLimit, withOAuth, false},
	{http.MethodDelete, "/access-bundles/{accessBundleId}", "deleteAgentVaultAccessBundle", route.WriteLimit, withOAuth, false},
	{http.MethodPost, "/access-bundles/{accessBundleId}/services", "addAgentVaultAccessBundleService", route.WriteLimit, withOAuth, false},
	{http.MethodDelete, "/access-bundles/{accessBundleId}/services/{serviceId}", "removeAgentVaultAccessBundleService", route.WriteLimit, withOAuth, false},
	{http.MethodGet, "/access-bundles/{accessBundleId}/skills", "listAgentVaultAccessBundleSkills", route.ReadLimit, withOAuth, false},
	{http.MethodPost, "/access-bundles/{accessBundleId}/skills", "addAgentVaultAccessBundleSkill", route.WriteLimit, withOAuth, false},
	{http.MethodDelete, "/access-bundles/{accessBundleId}/skills/{skillId}", "removeAgentVaultAccessBundleSkill", route.WriteLimit, withOAuth, false},
	{http.MethodGet, "/access-bundles/{accessBundleId}/members", "listAgentVaultAccessBundleMembers", route.ReadLimit, withOAuth, false},
	{http.MethodGet, "/access-bundles/{accessBundleId}/members/available", "listAvailableAgentVaultAccessBundleMembers", route.ReadLimit, withOAuth, false},
	{http.MethodPost, "/access-bundles/{accessBundleId}/members", "addAgentVaultAccessBundleMembers", route.WriteLimit, userOrIdentity, false},
	{http.MethodDelete, "/access-bundles/{accessBundleId}/members", "revokeAgentVaultAccessBundleMembers", route.WriteLimit, userOrIdentity, false},
	{http.MethodGet, "/delegations", "listAgentVaultDelegations", route.ReadLimit, userOrIdentity, false},
	{http.MethodGet, "/delegations/{machineIdentityId}", "getAgentVaultDelegation", route.ReadLimit, userOrIdentity, false},
	{http.MethodPut, "/delegations/{machineIdentityId}", "setAgentVaultDelegation", route.WriteLimit, userOrIdentity, false},
	{http.MethodGet, "/delegations/{machineIdentityId}/subjects/available", "listAvailableAgentVaultDelegationSubjects", route.ReadLimit, userOrIdentity, false},
	{http.MethodPost, "/delegations/{machineIdentityId}/subjects", "addAgentVaultDelegationSubjects", route.WriteLimit, userOrIdentity, false},
	{http.MethodDelete, "/delegations/{machineIdentityId}/subjects", "removeAgentVaultDelegationSubjects", route.WriteLimit, userOrIdentity, false},
	{http.MethodDelete, "/delegations/{machineIdentityId}", "deleteAgentVaultDelegation", route.WriteLimit, userOrIdentity, false},
	{http.MethodGet, "/members", "listAgentVaultMembers", route.ReadLimit, withOAuth, false},
	{http.MethodGet, "/members/available", "listAvailableAgentVaultMembers", route.ReadLimit, withOAuth, false},
	{http.MethodPost, "/members", "addAgentVaultMembers", route.WriteLimit, userOrIdentity, false},
	{http.MethodPatch, "/members", "updateAgentVaultMemberRoles", route.WriteLimit, userOrIdentity, false},
	{http.MethodDelete, "/members", "revokeAgentVaultMembers", route.WriteLimit, userOrIdentity, false},
	{http.MethodGet, "/services", "listAgentVaultServices", route.ReadLimit, withOAuth, false},
	{http.MethodGet, "/services/{serviceId}", "getAgentVaultService", route.ReadLimit, withOAuth, false},
	{http.MethodPost, "/services", "createAgentVaultService", route.WriteLimit, withOAuth, false},
	{http.MethodPatch, "/services/{serviceId}", "updateAgentVaultService", route.WriteLimit, withOAuth, false},
	{http.MethodPost, "/services/{serviceId}/authorizations", "createAgentVaultServiceAuthorization", route.WriteLimit, withOAuth, false},
	{http.MethodPost, "/services/{serviceId}/authorizations/complete", "completeAgentVaultServiceAuthorization", route.WriteLimit, withOAuth, false},
	{http.MethodPost, "/services/mcp-tools/list", "listAgentVaultMcpTools", route.WriteLimit, withOAuth, true},
	{http.MethodDelete, "/services/{serviceId}", "deleteAgentVaultService", route.WriteLimit, withOAuth, false},
	{http.MethodPatch, "/services/{serviceId}/personal-values", "setAgentVaultServicePersonalValues", route.WriteLimit, withOAuth, false},
	{http.MethodPost, "/services/{serviceId}/personal-values/oauth-connection", "connectAgentVaultServicePersonalOauth", route.WriteLimit, jwtOnly, true},
	{http.MethodDelete, "/services/{serviceId}/personal-values", "deleteAgentVaultServicePersonalValues", route.WriteLimit, withOAuth, false},
	{http.MethodPost, "/skills", "createAgentVaultSkill", route.WriteLimit, withOAuth, false},
	{http.MethodGet, "/skills", "listAgentVaultSkills", route.ReadLimit, withOAuth, false},
	{http.MethodGet, "/skills/builtin", "getAgentVaultBuiltinSkill", route.ReadLimit, withOAuth, false},
	{http.MethodGet, "/skills/{skillId}", "getAgentVaultSkill", route.ReadLimit, withOAuth, false},
	{http.MethodPatch, "/skills/{skillId}", "updateAgentVaultSkill", route.WriteLimit, withOAuth, false},
	{http.MethodDelete, "/skills/{skillId}", "deleteAgentVaultSkill", route.WriteLimit, withOAuth, false},
	{http.MethodGet, "/skills/{skillId}/versions", "listAgentVaultSkillVersions", route.ReadLimit, withOAuth, false},
	{http.MethodGet, "/skills/{skillId}/versions/{version}", "getAgentVaultSkillVersion", route.ReadLimit, withOAuth, false},
	{http.MethodPost, "/skills/{skillId}/versions/{version}/restore", "restoreAgentVaultSkillVersion", route.WriteLimit, withOAuth, false},
	{http.MethodGet, "/variables", "listAgentVaultVariables", route.ReadLimit, withOAuth, false},
	{http.MethodPost, "/variables", "createAgentVaultVariable", route.WriteLimit, withOAuth, false},
	{http.MethodPatch, "/variables/{variableId}", "updateAgentVaultVariable", route.WriteLimit, withOAuth, false},
	{http.MethodPost, "/variables/{variableId}/authorizations", "createAgentVaultVariableAuthorization", route.WriteLimit, withOAuth, false},
	{http.MethodPost, "/variables/{variableId}/authorizations/complete", "completeAgentVaultVariableAuthorization", route.WriteLimit, withOAuth, false},
	{http.MethodDelete, "/variables/{variableId}", "deleteAgentVaultVariable", route.WriteLimit, withOAuth, false},
	{http.MethodGet, "/variables/{variableId}/value", "getAgentVaultVariableValue", route.SecretsLimit, withOAuth, false},
	{http.MethodGet, "/services/{serviceId}/members", "listAgentVaultServiceMembers", route.ReadLimit, withOAuth, false},
	{http.MethodGet, "/services/{serviceId}/members/available", "listAvailableAgentVaultServiceMembers", route.ReadLimit, withOAuth, false},
	{http.MethodPost, "/services/{serviceId}/members", "addAgentVaultServiceMembers", route.WriteLimit, userOrIdentity, false},
	{http.MethodDelete, "/services/{serviceId}/members", "revokeAgentVaultServiceMembers", route.WriteLimit, userOrIdentity, false},
	{http.MethodGet, "/skills/{skillId}/members", "listAgentVaultSkillMembers", route.ReadLimit, withOAuth, false},
	{http.MethodGet, "/skills/{skillId}/members/available", "listAvailableAgentVaultSkillMembers", route.ReadLimit, withOAuth, false},
	{http.MethodPost, "/skills/{skillId}/members", "addAgentVaultSkillMembers", route.WriteLimit, userOrIdentity, false},
	{http.MethodDelete, "/skills/{skillId}/members", "revokeAgentVaultSkillMembers", route.WriteLimit, userOrIdentity, false},
}

// RegisterPending declares the routes not ported yet, with the TS method, path, operationId, auth and rate limit.
func RegisterPending(r *route.Router) {
	for _, p := range pendingRoutes {
		route.Register(r, route.Route[route.Empty, struct{}]{
			Method: p.method, Path: p.path, OperationID: p.operationID, Tags: []string{"Agent Vault"},
			RateLimit: p.rateLimit, Auth: p.auth, Hidden: p.hidden,
			Handler: func(context.Context, *route.Empty) (*struct{}, error) {
				return nil, errutil.NotImplemented("This Agent Vault endpoint is not available in this server yet")
			},
		})
	}
}
