package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"

	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	appconngithub "github.com/infisical/api/internal/domain/platform/appconnection/providers/github"
	appconngitlab "github.com/infisical/api/internal/domain/platform/appconnection/providers/gitlab"
	appconnregistry "github.com/infisical/api/internal/domain/platform/appconnection/registry"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	providersservice "github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	"github.com/infisical/api/internal/domain/platform/gateway/tunnel"

	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/github"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/gitlab"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/hcvault"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/heroku"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/netlify"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/railway"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/render"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/supabase"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/terraformcloud"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/vercel"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// SecretSyncProviderDeps is the name under which the destination providers' dependencies are provided.
const SecretSyncProviderDeps = "secretsmanager/secretsync/providers"

const secretSyncHTTPTimeout = 30 * time.Second

func init() {
	// Destinations G-Z that port/SCOPE.md defers: their rows still list, read and delete.
	for _, d := range []struct {
		destination          provider.Slug
		connection           string
		canImport, canRemove bool
	}{
		{provider.HasuraCloud, "hasura-cloud", true, true},
		{provider.Humanitec, "humanitec", false, true},
		{provider.Jenkins, "jenkins", false, true},
		{provider.Keeper, "keeper", true, true},
		{provider.LaravelForge, "laravel-forge", true, true},
		{provider.Northflank, "northflank", true, true},
		{provider.OCIVault, "oci", true, true},
		{provider.OctopusDeploy, "octopus-deploy", false, true},
		{provider.Ona, "ona", false, true},
		{provider.OVH, "ovh", true, true},
		{provider.Portainer, "portainer", true, true},
		{provider.Qovery, "qovery", false, true},
		{provider.Rundeck, "rundeck", false, true},
		{provider.Snowflake, "snowflake", false, true},
		{provider.Spacelift, "spacelift", false, true},
		{provider.TeamCity, "teamcity", true, true},
		{provider.TravisCI, "travis-ci", false, true},
		{provider.TriggerDev, "trigger-dev", false, true},
		{provider.Windmill, "windmill", true, true},
		{provider.Zabbix, "zabbix", true, true},
	} {
		provider.RegisterDeferred(d.destination, d.connection, d.canImport, d.canRemove)
	}

	RegisterDomain(Domain{
		Name: "secretsmanager/secretsync/providers",
		Build: func(ctx context.Context, w *Wiring) error {
			Provide(w, SecretSyncProviderDeps, newSecretSyncProviderDeps(w))
			return nil
		},
		Mount: func(*Wiring) {},
	})
}

func newSecretSyncProviderDeps(w *Wiring) *provider.Deps {
	return &provider.Deps{
		HTTPClient:        URLEgressPolicy(w.Infra.Config, false).HTTPClient(secretSyncHTTPTimeout),
		Logger:            w.Logger,
		GitHubAppToken:    secretSyncConnections{w}.GitHubAppToken,
		RefreshOAuthToken: secretSyncConnections{w}.RefreshOAuthToken,
		GatewayHTTPClient: secretSyncConnections{w}.GatewayHTTPClient,
	}
}

// secretSyncConnections mints destination credentials through the app connection domain. Its
// services are resolved per call because syncs run after every domain is built.
type secretSyncConnections struct{ w *Wiring }

func (c secretSyncConnections) GitHubAppToken(ctx context.Context, conn provider.Connection) (string, string, error) {
	revealed, err := Resolve[*appconnservice.Service](c.w, AppConnections).Reveal(ctx, conn.ID, pgtx.Replica)
	if err != nil {
		return "", "", err
	}
	if revealed == nil {
		return "", "", errutil.NotFound("App connection with ID '%s' not found", conn.ID)
	}
	deps := Resolve[*appconnregistry.Deps](c.w, AppConnectionProviderDeps)
	return appconngithub.AppSession(ctx, deps, appconnmodels.ProviderGitHub, revealed)
}

func (c secretSyncConnections) RefreshOAuthToken(ctx context.Context, conn provider.Connection) (string, error) {
	var credentials appconnmodels.Credentials
	if err := json.Unmarshal(conn.Credentials, &credentials); err != nil {
		return "", fmt.Errorf("decode %s connection credentials: %w", conn.App, err)
	}
	switch appconnmodels.Provider(conn.App) {
	case appconnmodels.ProviderGitLab:
		deps := Resolve[*appconnregistry.Deps](c.w, AppConnectionProviderDeps)
		updated, err := appconngitlab.RefreshCredentials(ctx, deps, credentials)
		if err != nil {
			return "", err
		}
		err = Resolve[*appconnservice.Service](c.w, AppConnections).SaveRefreshedCredentials(ctx, conn.ID, updated, conn.CredentialsHash)
		if err != nil {
			return "", errutil.BadRequest("Unable to refresh GitLab token").WithErr(err)
		}
		return updated.String("accessToken"), nil
	case appconnmodels.ProviderHeroku:
		lookups := Resolve[*providersservice.Lookups](c.w, AppConnectionLookups)
		return lookups.RefreshHerokuToken(ctx, conn.ID, credentials.String("refreshToken"))
	default:
		return "", errutil.NotImplemented("OAuth token refresh is not supported for %s connections", conn.App)
	}
}

// GatewayHTTPClient opens one TCP tunnel per request to the target's host and port through the
// connection's gateway, and does TLS itself with the target's hostname, as the TS proxy does. The
// gateway enforces its own egress rules, so the client skips the egress policy.
func (c secretSyncConnections) GatewayHTTPClient(ctx context.Context, conn provider.Connection, targetURL string) (*http.Client, error) {
	target, err := url.Parse(targetURL)
	if err != nil || target.Hostname() == "" {
		return nil, errutil.BadRequest("Invalid URL")
	}
	port := 80
	if target.Scheme == "https" {
		port = 443
	}
	if target.Port() != "" {
		if port, err = strconv.Atoi(target.Port()); err != nil {
			return nil, errutil.BadRequest("Invalid URL")
		}
	}
	var gatewayID, poolID string
	if conn.GatewayID != nil {
		gatewayID = conn.GatewayID.String()
	}
	if conn.GatewayPoolID != nil {
		poolID = conn.GatewayPoolID.String()
	}
	effective, err := Resolve[*gatewayservice.RoutingService](c.w, GatewayRoutingServiceName).ResolveEffectiveGatewayID(ctx, gatewayID, poolID, nil, "")
	if err != nil {
		return nil, err
	}
	details, err := Resolve[*gatewayservice.ConnectionService](c.w, GatewayConnectionServiceName).PlatformConnectionDetails(ctx, gatewayservice.PlatformTarget{
		GatewayID: effective, TargetHost: target.Hostname(), TargetPort: port,
	})
	if err != nil {
		return nil, err
	}
	if details == nil {
		return nil, errutil.NotFound("Gateway with ID '%s' was not found. It was either deleted, or created on the legacy gateway system, which is no longer supported. Deploy a new gateway under Organization Settings > Networking and select it on this resource, or remove the gateway to connect directly.", effective)
	}
	tunnels := Resolve[*tunnel.Client](c.w, GatewayTunnelClientName)
	tunnelTarget := details.Target()
	host := target.Host
	return &http.Client{
		Timeout: secretSyncHTTPTimeout,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return tunnels.Dial(ctx, tunnelTarget, tunnel.Options{Protocol: tunnel.ProtocolTCP})
			},
			DisableKeepAlives: true,
		},
		// The tunnel only reaches the one host its certificate was signed for.
		CheckRedirect: func(req *http.Request, _ []*http.Request) error {
			if req.URL.Host != host {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}, nil
}
