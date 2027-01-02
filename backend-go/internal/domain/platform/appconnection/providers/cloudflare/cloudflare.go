package cloudflare

import (
	"context"
	"errors"
	"fmt"
	"regexp"

	cf "github.com/cloudflare/cloudflare-go/v6"
	"github.com/cloudflare/cloudflare-go/v6/option"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

const provider = models.ProviderCloudflare

var accountIDPattern = regexp.MustCompile("^[A-Za-z0-9_-]+$")

func init() {
	registry.Register(registry.Definition{
		App: provider,
		Methods: []registry.Method{{
			Method: "api-token", Name: "API Token", Sanitized: []string{"accountId"},
			Credentials: credschema.Object{Fields: []credschema.Field{
				{Name: "accountId", Trim: true, Min: 1, MinMsg: "Account ID required", Max: 256, MaxMsg: "Account ID cannot exceed 256 characters",
					Pattern: accountIDPattern, PatternMsg: "Account ID can only contain alphanumeric characters, underscores, and hyphens"},
				{Name: "apiToken", Trim: true, Min: 1, MinMsg: "API token required", Max: 256, MaxMsg: "API token cannot exceed 256 characters"},
			}},
		}},
		Validate: validate, Routes: registerLookups,
	})
}

type client struct {
	sdk     *cf.Client
	account string
}

func newClient(deps *registry.Deps, credentials models.Credentials) client {
	id, _ := credentials["accountId"].(string)
	token, _ := credentials["apiToken"].(string)
	sdk := &cf.Client{Options: []option.RequestOption{
		option.WithHTTPClient(deps.HTTPClient), option.WithAPIToken(token),
		option.WithBaseURL("https://api.cloudflare.com/client/v4/"), option.WithMaxRetries(0),
	}}
	return client{sdk: sdk, account: id}
}

func (c client) accountPath() string {
	return "accounts/" + c.account
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	c := newClient(deps, in.Credentials)
	var result *map[string]any
	if err := c.sdk.Get(ctx, c.accountPath(), nil, &result); err != nil {
		return nil, errutil.BadRequest("Failed to validate credentials: %s", errorMessage(err))
	}
	if result == nil {
		return nil, errutil.BadRequest("Unable to validate connection: verify credentials")
	}
	return in.Credentials, nil
}

func errorMessage(err error) string {
	var apiError *cf.Error
	if errors.As(err, &apiError) {
		if len(apiError.Errors) != 0 && apiError.Errors[0].Message != "" {
			return apiError.Errors[0].Message
		}
		return fmt.Sprintf("Request failed with status code %d", apiError.StatusCode)
	}
	return "Unknown error"
}
