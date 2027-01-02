// Package fireworks registers the Fireworks app connection provider.
// Spec: backend/src/domains/platform/app-connections/ce/clients/fireworks/client.ts.
package fireworks

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"time"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

const apiBaseURL = "https://api.fireworks.ai"

var accountIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)

func init() {
	registry.Register(registry.Definition{
		App: models.ProviderFireworks,
		Methods: []registry.Method{{
			Method: "api-key",
			Name:   "API Key",
			Credentials: credschema.Object{Fields: []credschema.Field{
				{
					Name: "accountId", Kind: credschema.String, Trim: true, Min: 1, MinMsg: "Account ID required",
					Pattern: accountIDPattern, PatternMsg: "Account ID contains invalid characters",
				},
				credschema.Required("apiKey", "API Key required"),
			}},
			Sanitized: []string{"accountId"},
		}},
		Validate: validate,
	})
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	refused := errutil.Unauthorized("Unable to validate connection: invalid API key or account ID")
	accountID, _ := in.Credentials["accountId"].(string)
	apiKey, _ := in.Credentials["apiKey"].(string)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiBaseURL+"/v1/accounts/"+url.PathEscape(accountID), nil)
	if err != nil {
		return nil, refused.WithErrf("fireworks.validate: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	res, err := deps.Egress.HTTPClient(30 * time.Second).Do(req)
	if err != nil {
		return nil, refused.WithErrf("fireworks.validate: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, refused
	}
	return in.Credentials, nil
}
