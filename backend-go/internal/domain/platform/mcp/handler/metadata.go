package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// ServerURLs are where this instance's authorization server and MCP endpoint are reached. SiteURL may be
// empty: only a request for the metadata needs it, so the request refuses rather than the boot.
type ServerURLs struct {
	SiteURL      string
	MCPServerURL string
}

func (u ServerURLs) site() (string, error) {
	if u.SiteURL == "" {
		return "", errutil.BadRequest("The Infisical MCP server is unavailable because SITE_URL is not set. Set it to this instance's public URL.")
	}
	return u.SiteURL, nil
}

// siteMCPResource is the endpoint on SITE_URL; mcpResource is the MCP server URL when one is set.
func (u ServerURLs) siteMCPResource() (string, error) {
	site, err := u.site()
	if err != nil {
		return "", err
	}
	return site + auth.MCPEndpointPath, nil
}

func (u ServerURLs) mcpResource() (string, error) {
	siteResource, err := u.siteMCPResource()
	if err != nil || u.MCPServerURL == "" {
		return siteResource, err
	}
	return u.MCPServerURL, nil
}

type resourceMetadata struct {
	Resource               string   `json:"resource"`
	AuthorizationServers   []string `json:"authorization_servers"`
	ScopesSupported        []string `json:"scopes_supported"`
	BearerMethodsSupported []string `json:"bearer_methods_supported"`
}

var oauthScopes = []string{
	string(auth.OAuthScopeSecretsDescribe), string(auth.OAuthScopeSecretsRead), string(auth.OAuthScopeSecretsWrite),
	string(auth.OAuthScopeCertificateManagerRead), string(auth.OAuthScopeCertificateManagerWrite),
}

// RegisterResourceMetadata serves the RFC 9728 documents naming the server that issues tokens for
// the MCP endpoint, one per address, under /.well-known/oauth-protected-resource.
func RegisterResourceMetadata(r *route.Router, urls ServerURLs) {
	documents := []struct {
		path, operationID string
		resource          func() (string, error)
	}{
		{auth.MCPEndpointPath, "getMcpProtectedResourceMetadata", urls.siteMCPResource},
		{auth.MCPServerURLMetadataPath, "getMcpServerUrlProtectedResourceMetadata", urls.mcpResource},
	}
	for _, d := range documents {
		route.Register(r, route.Route[route.Empty, resourceMetadata]{
			Method: http.MethodGet, Path: d.path, OperationID: d.operationID, Hidden: true, RateLimit: ratelimit.PublicJwksLimit,
			Handler: func(context.Context, *route.Empty) (*resourceMetadata, error) {
				resource, err := d.resource()
				if err != nil {
					return nil, err
				}
				site, err := urls.site()
				if err != nil {
					return nil, err
				}
				return &resourceMetadata{
					Resource: resource, AuthorizationServers: []string{site + "/api/v1/oauth"},
					ScopesSupported: oauthScopes, BearerMethodsSupported: []string{"header"},
				}, nil
			},
		})
	}
}
