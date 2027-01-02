// Package anthropic registers the Anthropic app connection provider.
// Spec: backend/src/domains/platform/app-connections/ce/clients/anthropic/client.ts.
package anthropic

import (
	"context"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	apiBaseURL = "https://api.anthropic.com/v1"
	apiVersion = "2023-06-01"
)

func init() {
	registry.Register(registry.Definition{
		App: models.ProviderAnthropic,
		Methods: []registry.Method{{
			Method:      "api-key",
			Name:        "API Key",
			Credentials: credschema.Object{Fields: []credschema.Field{credschema.Required("apiKey", "API Key required")}},
		}},
		Validate: validate,
	})
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	refused := errutil.Unauthorized("Unable to validate connection: invalid API key")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiBaseURL+"/models", nil)
	if err != nil {
		return nil, refused.WithErrf("anthropic.validate: %w", err)
	}
	apiKey, _ := in.Credentials["apiKey"].(string)
	req.Header.Set("x-api-key", apiKey)
	req.Header.Set("anthropic-version", apiVersion)
	res, err := deps.Egress.HTTPClient(30 * time.Second).Do(req)
	if err != nil {
		return nil, refused.WithErrf("anthropic.validate: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, refused
	}
	return in.Credentials, nil
}
