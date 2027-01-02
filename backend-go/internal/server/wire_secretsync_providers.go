package server

import (
	"context"
	"time"

	"github.com/google/uuid"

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
			cfg := w.Infra.Config
			Provide(w, SecretSyncProviderDeps, &provider.Deps{
				HTTPClient: URLEgressPolicy(cfg, false).HTTPClient(secretSyncHTTPTimeout),
				// TODO(port): app-connections-core: persist refreshed credentials, mint GitHub App
				// installation tokens and refresh OAuth tokens through the app connection service.
				SaveCredentials: func(context.Context, uuid.UUID, any, string) error {
					return errutil.NotImplemented("Saving app connection credentials is not implemented yet")
				},
				GitHubAppToken: func(context.Context, provider.Connection) (string, string, error) {
					return "", "", errutil.NotImplemented("GitHub App connections are not implemented yet")
				},
				RefreshOAuthToken: func(context.Context, provider.Connection) (string, error) {
					return "", errutil.NotImplemented("OAuth app connection token refresh is not implemented yet")
				},
			})
			return nil
		},
		Mount: func(*Wiring) {},
	})
}
