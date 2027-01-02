package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// unported mounts a lookup whose provider client (an LDAP, Snowflake or OCI driver) is not in the
// Go backend yet, so callers get a 501 rather than a 404.
func unported(r *route.Router, path, operationID string, authSpec route.AuthSpec, provider string) {
	lookup(r, path, operationID, authSpec,
		func(context.Context, *auth.Identity, *connectionReq) (*route.Empty, error) {
			return nil, errutil.NotImplemented("%s lookups are not supported yet", provider)
		})
}

func (h *Handler) registerLDAP(r *route.Router) {
	unported(r, "/{connectionId}/machines", "listLdapDirectoryMachines", machineAuth(), "LDAP")
	unported(r, "/{connectionId}/groups", "listLdapDirectoryGroups", machineAuth(), "LDAP")
}

func (h *Handler) registerSnowflake(r *route.Router) {
	unported(r, "/{connectionId}/databases", "listSnowflakeDatabases", sessionAuth(), "Snowflake")
	unported(r, "/{connectionId}/schemas", "listSnowflakeSchemas", sessionAuth(), "Snowflake")
	unported(r, "/{connectionId}/users", "listSnowflakeUsers", sessionAuth(), "Snowflake")
}

// The TS OCI routes declare no operationId; these follow the naming of their siblings.
func (h *Handler) registerOCI(r *route.Router) {
	unported(r, "/{connectionId}/compartments", "listOCICompartments", sessionAuth(), "OCI")
	unported(r, "/{connectionId}/vaults", "listOCIVaults", sessionAuth(), "OCI")
	unported(r, "/{connectionId}/vault-keys", "listOCIVaultKeys", sessionAuth(), "OCI")
}
