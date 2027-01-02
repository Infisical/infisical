package service

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func (l *Lookups) ValidateCredentials(ctx context.Context, app models.App, method string, credentials map[string]json.RawMessage) ([]byte, error) {
	expected, field, label := "api-key", "apiKey", "API Key"
	prefix := "Failed to validate credentials"
	var target string
	var adminKey bool
	switch app {
	case models.AppOpenAI:
		target = openAIAPIURL + "/organization/admin_api_keys?limit=1"
		adminKey = true
	case models.AppOpenRouter:
		target = openRouterAPIURL + "/keys"
		adminKey = true
	case models.AppRender:
		target, label = "https://api.render.com/v1/users", "API key"
	case models.AppNetlify:
		target = "https://api.netlify.com/api/v1/accounts"
		expected, field, label = "access-token", "accessToken", "Access Token"
	case models.AppNorthflank:
		target = "https://api.northflank.com/v1/projects"
		expected, field, label = "api-token", "apiToken", "API Token"
		prefix = "Failed to validate Northflank credentials"
	default:
		return nil, errutil.NotImplemented("Credential validation is not available for %s", app.Name()).WithShownMessage()
	}
	if method != expected {
		return nil, errutil.Invalid("Invalid discriminator value. Expected '"+expected+"'", "method")
	}
	var key string
	if json.Unmarshal(credentials[field], &key) != nil || strings.TrimSpace(key) == "" {
		return nil, errutil.Invalid(label+" required", "credentials", field)
	}
	key = strings.TrimSpace(key)
	headers := bearer(key)
	if app == models.AppRender && len([]rune(key)) > 256 {
		return nil, errutil.Invalid("API key cannot exceed 256 characters", "credentials", field)
	}
	if adminKey {
		headers["Content-Type"] = "application/json"
	}
	if err := l.doJSON(ctx, httpCall{URL: target, Headers: headers}, nil); err != nil {
		if adminKey {
			return nil, errutil.Unauthorized("Unable to validate connection: invalid API key or insufficient permissions")
		}
		return nil, errutil.BadRequest("%s: %s", prefix, requestMessage(err))
	}
	return json.Marshal(map[string]string{field: key})
}
