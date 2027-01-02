package azurekeyvault

import (
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/azureauth"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
)

func init() {
	client := azureauth.Client{Scope: "https://vault.azure.net/.default", OAuthScope: "openid offline_access https://vault.azure.net/.default", EnvPrefix: "INF_APP_CONNECTION_AZURE_KEY_VAULT"}
	d := client.Definition(models.ProviderAzureKeyVault, azureauth.OAuthMethod(true), azureauth.SecretMethod(), azureauth.CertificateMethod(), azureauth.ManagedMethod())
	d.SupportsGateways = true
	registry.Register(d)
}
