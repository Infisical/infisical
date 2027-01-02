package service

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func (l *Lookups) ValidateCredentials(ctx context.Context, app models.App, method string, credentials map[string]json.RawMessage) ([]byte, error) {
	if err := requireSupportedProvider(app); err != nil {
		return nil, err
	}
	expected, field, label := "api-key", "apiKey", "API Key"
	prefix := "Failed to validate credentials"
	call := httpCall{}
	var adminKey bool
	switch app {
	case models.AppOpenAI:
		call.URL = openAIAPIURL + "/organization/admin_api_keys?limit=1"
		adminKey = true
	case models.AppRender:
		call.URL, label = "https://api.render.com/v1/users", "API key"
	case models.AppNetlify:
		call.URL = "https://api.netlify.com/api/v1/accounts"
		expected, field, label = "access-token", "accessToken", "Access Token"
	case models.AppVercel, models.AppTerraformCloud:
		expected, field, label = "api-token", "apiToken", "API Token"
		if app == models.AppVercel {
			call.URL = vercelAPIURL + "/v2/user"
		} else {
			call.URL = terraformCloudAPIURL + "/api/v2/organizations"
		}
	case models.AppOnePass, models.AppHCVault, models.AppHeroku, models.AppRailway, models.AppSupabase:
		return l.validateHTTPCredentials(ctx, app, method, credentials)
	case models.AppPostgres, models.AppMySql, models.AppMsSql, models.AppOracleDB, models.AppRedis, models.AppSSH:
		return l.validateProtocolCredentials(ctx, app, method, credentials)
	case models.AppMongoDB:
		return l.validateMongoCredentials(ctx, method, credentials)
	case models.AppLDAP:
		return l.validateLDAPCredentials(ctx, method, credentials)
	default:
		return nil, errutil.BadRequest("%s is not supported in this version", app.Name())
	}
	if method != expected {
		return nil, errutil.Invalid("Invalid discriminator value. Expected '"+expected+"'", "method")
	}
	key, err := requiredCredential(credentials, field, label)
	if err != nil {
		return nil, err
	}
	call.Headers = bearer(key)
	if app == models.AppRender && len([]rune(key)) > 256 {
		return nil, errutil.Invalid("API key cannot exceed 256 characters", "credentials", field)
	}
	var response []byte
	if adminKey {
		call.Headers["Content-Type"] = "application/json"
	} else if app == models.AppTerraformCloud {
		call.Headers["Content-Type"] = "application/vnd.api+json"
	}
	if err := l.doJSON(ctx, call, &response); err != nil {
		if adminKey {
			return nil, errutil.Unauthorized("Unable to validate connection: invalid API key or insufficient permissions")
		}
		if app == models.AppVercel {
			return nil, errutil.BadRequest("%s: %s", prefix, strings.ReplaceAll(providerResponseMessage(err), key, "********************"))
		}
		return nil, errutil.BadRequest("%s: %s", prefix, requestMessage(err))
	}
	if app == models.AppTerraformCloud && emptyProviderResponse(response) {
		return nil, errutil.InternalServer("Failed to get organizations: Response was empty").WithName("ExternalSystemError")
	}
	return json.Marshal(map[string]string{field: key})
}

func requiredCredential(fields map[string]json.RawMessage, key, label string) (string, error) {
	var value string
	if json.Unmarshal(fields[key], &value) != nil || strings.TrimSpace(value) == "" {
		return "", errutil.Invalid(label+" required", "credentials", key)
	}
	return strings.TrimSpace(value), nil
}
