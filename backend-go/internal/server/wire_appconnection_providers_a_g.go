package server

// Providers A-G of the app connection registry. Each package registers itself from init().
import (
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/adcs"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/anthropic"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/aws"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azureadcs"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azureappconfiguration"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azureclientsecrets"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azuredevops"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azuredns"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azureentraid"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azurekeyvault"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/bitbucket"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/circleci"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/cloudflare"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/devin"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/digitalocean"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/externalinfisical"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/fireworks"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/flyio"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/gcp"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/github"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/githubradar"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/gitlab"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/onepassword"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
)

func init() {
	registry.RegisterDeferred(models.ProviderAuth0, registry.Method{Method: "client-credentials", Sanitized: []string{"audience", "clientId", "domain"}})
	registry.RegisterDeferred(models.ProviderAzureBlobStorage,
		registry.Method{Method: "client-secret", Sanitized: []string{"accountName", "tenantId", "clientId"}},
		registry.Method{Method: "access-key", Sanitized: []string{"accountName"}})
	registry.RegisterDeferred(models.ProviderBuildkite, registry.Method{Method: "api-token"})
	registry.RegisterDeferred(models.ProviderCamunda, registry.Method{Method: "client-credentials", Sanitized: []string{"clientId"}})
	registry.RegisterDeferred(models.ProviderCheckly, registry.Method{Method: "api-key"})
	registry.RegisterDeferred(models.ProviderChef, registry.Method{Method: "user-key", Sanitized: []string{"serverUrl", "orgName", "userName"}})
	registry.RegisterDeferred(models.ProviderClickHouse, registry.Method{Method: "username-and-password", Sanitized: []string{
		"host", "database", "port", "username", "sslEnabled", "sslRejectUnauthorized", "sslCertificate",
	}})
	registry.RegisterDeferred(models.ProviderCloud66, registry.Method{Method: "access-token"})
	registry.RegisterDeferred(models.ProviderConvex, registry.Method{Method: "personal-access-token", Sanitized: []string{"instanceUrl"}})
	registry.RegisterDeferred(models.ProviderCoolify, registry.Method{Method: "api-token", Sanitized: []string{"instanceUrl"}})
	registry.RegisterDeferred(models.ProviderDatabricks, registry.Method{Method: "service-principal", Sanitized: []string{"clientId", "workspaceUrl", "scopes"}})
	registry.RegisterDeferred(models.ProviderDatadog, registry.Method{Method: "token", Sanitized: []string{"url"}}, registry.Method{Method: "api-key", Sanitized: []string{"url"}})
	registry.RegisterDeferred(models.ProviderDaytona, registry.Method{Method: "api-key", Sanitized: []string{"organizationId"}})
	registry.RegisterDeferred(models.ProviderDbt, registry.Method{Method: "api-token", Sanitized: []string{"instanceUrl", "accountId"}})
	registry.RegisterDeferred(models.ProviderDevin)
	registry.RegisterDeferred(models.ProviderDigiCert, registry.Method{Method: "api-key", Sanitized: []string{"region"}})
	registry.RegisterDeferred(models.ProviderDNSMadeEasy, registry.Method{Method: "api-key-secret", Sanitized: []string{"apiKey"}})
	registry.RegisterDeferred(models.ProviderDoppler, registry.Method{Method: "api-token"})
	registry.RegisterDeferred(models.ProviderF5BigIp, registry.Method{Method: "basic-auth", Sanitized: []string{"hostname", "port", "username", "sslRejectUnauthorized", "sslCertificate"}})
	registry.RegisterDeferred(models.ProviderFireworks)
	registry.RegisterDeferred(models.ProviderGitHubIac, registry.Method{Method: "github-app"})
	registry.RegisterDeferred(models.ProviderGoDaddy, registry.Method{Method: "api-key"})
}
