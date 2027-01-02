package digitalocean

import (
	"context"
	"errors"
	"net/http"

	"github.com/digitalocean/godo"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const provider = models.ProviderDigitalOcean

func init() {
	registry.Register(registry.Definition{
		App: provider, OptionName: "Digital Ocean",
		Methods: []registry.Method{{
			Method: "api-token", Name: "API Token",
			Credentials: credschema.Object{Fields: []credschema.Field{{
				Name: "apiToken", Trim: true, Min: 1, MinMsg: "API Token required", Max: 255,
			}}},
		}},
		Validate: validate, Routes: registerLookups,
	})
}

func apps(ctx context.Context, deps *registry.Deps, credentials models.Credentials) ([]*godo.App, error) {
	token, _ := credentials["apiToken"].(string)
	client, err := godo.New(deps.HTTPClient, godo.SetRequestHeaders(map[string]string{
		"Authorization": "Bearer " + token, "Accept": "application/json", "Content-Type": "application/json",
	}))
	if err != nil {
		return nil, err
	}
	out, _, err := client.Apps.List(ctx, nil)
	return out, err
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	if _, err := apps(ctx, deps, in.Credentials); err != nil {
		var response *godo.ErrorResponse
		if errors.As(err, &response) && response.Response != nil {
			return nil, errutil.BadRequest("Failed to validate credentials: Request failed with status code %d", response.Response.StatusCode)
		}
		return nil, errutil.BadRequest("Unable to validate connection - verify credentials")
	}
	return in.Credentials, nil
}

type appSpec struct {
	Name string `json:"name"`
}

type app struct {
	ID   string  `json:"id"`
	Spec appSpec `json:"spec"`
}

type appsResponse struct {
	Apps []app `json:"apps"`
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, appsResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/apps", OperationID: "listDigitalOceanApps",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*appsResponse, error) {
			connection, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			found, err := apps(ctx, deps.Deps, connection.Credentials)
			if err != nil {
				deps.Logger.WarnContext(ctx, "Failed to list apps on Digital Ocean")
			}
			out := make([]app, 0, len(found))
			for _, item := range found {
				if item != nil && item.Spec != nil {
					out = append(out, app{ID: item.ID, Spec: appSpec{Name: item.Spec.Name}})
				}
			}
			return &appsResponse{Apps: out}, nil
		},
	})
}
