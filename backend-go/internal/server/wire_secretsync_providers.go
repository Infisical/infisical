package server

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"

	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"

	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/bitbucket"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/circleci"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/cloudflarepages"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/digitalocean"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/externalinfisical"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/flyio"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/github"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/gitlab"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/hcvault"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/heroku"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/netlify"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/onepassword"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/railway"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/render"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/supabase"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/terraformcloud"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/vercel"
	"github.com/infisical/api/internal/platform/errutil"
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
	conns := func() *appconnservice.Service { return Resolve[*appconnservice.Service](w, AppConnections) }
	return &provider.Deps{
		HTTPClient: URLEgressPolicy(w.Infra.Config, false).HTTPClient(secretSyncHTTPTimeout),
		SaveCredentials: func(ctx context.Context, connectionID uuid.UUID, credentials any, ifCurrentHash string) error {
			encoded, err := json.Marshal(credentials)
			if err != nil {
				return fmt.Errorf("secretsync: encoding refreshed credentials: %w", err)
			}
			var refreshed appconnmodels.Credentials
			if err := json.Unmarshal(encoded, &refreshed); err != nil {
				return fmt.Errorf("secretsync: decoding refreshed credentials: %w", err)
			}
			return conns().SaveRefreshedCredentials(ctx, connectionID, refreshed, ifCurrentHash)
		},
		// TODO(port): app-connections-core: mint GitHub App installation tokens and refresh OAuth
		// tokens through the app connection service.
		GitHubAppToken: func(context.Context, provider.Connection) (string, string, error) {
			return "", "", errutil.NotImplemented("GitHub App connections are not implemented yet")
		},
		RefreshOAuthToken: func(context.Context, provider.Connection) (string, error) {
			return "", errutil.NotImplemented("OAuth app connection token refresh is not implemented yet")
		},
	}
}
