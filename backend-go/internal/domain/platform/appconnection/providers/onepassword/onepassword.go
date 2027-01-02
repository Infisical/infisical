package onepassword

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const provider = models.ProviderOnePass

func init() {
	registry.Register(registry.Definition{
		App: provider,
		Methods: []registry.Method{{
			Method: "api-token", Name: "API Token", Sanitized: []string{"instanceUrl"},
			Credentials: credschema.Object{Fields: []credschema.Field{
				{Name: "apiToken", Trim: true, Min: 1, MinMsg: "API Token required"},
				{Name: "instanceUrl", Trim: true, Min: 1, MinMsg: "Instance URL required", URL: true, URLMsg: "Invalid Connect Server instance URL"},
			}},
		}},
		Validate: validate, Routes: registerLookups,
	})
}

type vault struct {
	ID               string  `json:"id"`
	Name             string  `json:"name"`
	Type             string  `json:"type"`
	Items            float64 `json:"items"`
	AttributeVersion float64 `json:"attributeVersion"`
	ContentVersion   float64 `json:"contentVersion"`
	CreatedAt        string  `json:"createdAt"`
	UpdatedAt        string  `json:"updatedAt"`
}

func listVaults(ctx context.Context, deps *registry.Deps, credentials models.Credentials) ([]vault, error) {
	base, _ := credentials["instanceUrl"].(string)
	token, _ := credentials["apiToken"].(string)
	headers := http.Header{"Authorization": {"Bearer " + token}, "Accept": {"application/json"}}
	var vaults []vault
	_, err := registry.REST(ctx, deps, http.MethodGet, strings.TrimRight(base, "/")+"/v1/vaults", headers, nil, &vaults)
	return vaults, err
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	vaults, err := listVaults(ctx, deps, in.Credentials)
	if err != nil {
		if registry.ResponseStatus(err) == 0 {
			return nil, registry.RESTError(err, "Failed to validate credentials", "Failed to validate credentials: Invalid response from 1Password API")
		}
		return nil, registry.RESTError(err, "Failed to validate credentials", "Unable to validate connection: verify credentials")
	}
	if vaults == nil {
		return nil, errutil.BadRequest("Failed to validate credentials: Invalid response from 1Password API")
	}
	return in.Credentials, nil
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, []vault]{
		Method: http.MethodGet, Path: "/{connectionId}/vaults", OperationID: "listOnePasswordVaults",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*[]vault, error) {
			connection, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			vaults, err := listVaults(ctx, deps.Deps, connection.Credentials)
			if err != nil {
				deps.Logger.WarnContext(ctx, "Failed to establish connection with 1Password")
				vaults = nil
			}
			out := append([]vault{}, vaults...)
			return &out, nil
		},
	})
}
