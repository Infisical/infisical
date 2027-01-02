package azureappconfiguration

import (
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/azureauth"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
)

func init() {
	client := azureauth.Client{Scope: "https://azconfig.io/.default", OAuthScope: "openid offline_access https://azconfig.io/.default", EnvPrefix: "INF_APP_CONNECTION_AZURE_APP_CONFIGURATION"}
	d := client.Definition(models.ProviderAzureAppConfiguration, azureauth.OAuthMethod(true), azureauth.SecretMethod(), azureauth.ManagedMethod())

	registry.Register(d)
}
