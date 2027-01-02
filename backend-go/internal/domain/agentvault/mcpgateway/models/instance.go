package models

// Instance is what this Infisical instance's settings say about serving MCP gateways.
type Instance struct {
	SiteURL      string
	MCPServerURL string
	// ManagedEnabled is AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED: with it off the managed MCP gateway doesn't exist
	// for anyone, neither listed nor reachable.
	ManagedEnabled bool
}

// Org is the organization an admin acts in.
type Org struct {
	ID     string
	RootID string
}

// CantServeReason says why an MCP gateway in org can't serve apps on this instance, "" when it can. Apps sign in to
// Infisical before they reach a gateway, in the root organization, over https.
func (i Instance) CantServeReason(org Org) string {
	switch {
	case org.RootID != org.ID:
		return "MCP gateways are only available in the parent organization's projects, not in a sub-organization. Use a project of the parent organization."
	case i.SiteURL == "":
		return "An MCP gateway needs this Infisical instance's public address, which apps sign in at. Set SITE_URL on the Infisical server, then try again."
	case CanonicalResourceURL(i.SiteURL+OauthPath) == "":
		return "An MCP gateway needs Infisical to be reachable over HTTPS, since apps sign in there. Set SITE_URL to an https:// address, then try again."
	}
	return ""
}

// ManagedResource is the URL apps connect to the managed MCP gateway of projectID at. Derived from SITE_URL on every
// use and never stored, so a changed SITE_URL never leaves a stale one.
func (i Instance) ManagedResource(projectID string) string {
	raw := i.SiteURL + ManagedPathPrefix + projectID + EndpointPath
	if canonical := CanonicalResourceURL(raw); canonical != "" {
		return canonical
	}
	return raw
}
