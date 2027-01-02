// Package devin registers the Devin app connection provider.
// Spec: backend/src/domains/platform/app-connections/ce/clients/devin/client.ts.
package devin

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

const apiURL = "https://api.devin.ai"

func init() {
	registry.Register(registry.Definition{
		App: models.ProviderDevin,
		Methods: []registry.Method{{
			Method: "api-key",
			Name:   "API Key",
			Credentials: credschema.Object{Fields: []credschema.Field{{
				Name: "apiKey", Kind: credschema.String, Trim: true, Min: 1, MinMsg: "API Key required", Max: 1000,
				Check: func(value any) string {
					if key, _ := value.(string); !strings.HasPrefix(key, "cog_") {
						return "API Key must start with 'cog_'"
					}
					return ""
				},
			}}},
		}},
		Validate: validate,
	})
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiURL+"/v3/self", nil)
	if err != nil {
		return nil, errutil.BadRequest("Unable to validate connection: verify credentials").WithErrf("devin.validate: %w", err)
	}
	apiKey, _ := in.Credentials["apiKey"].(string)
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Accept", "application/json")
	res, err := deps.Egress.HTTPClient(30 * time.Second).Do(req)
	if err != nil {
		return nil, errutil.BadRequest("Failed to validate credentials: %s", "Network Error").WithErrf("devin.validate: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		// The message axios gives a refused request, which the TS backend passes on.
		return nil, errutil.BadRequest("Failed to validate credentials: %s", fmt.Sprintf("Request failed with status code %d", res.StatusCode))
	}
	return in.Credentials, nil
}
