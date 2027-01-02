package githubradar

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/github"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const provider = models.ProviderGitHubRadar
const prefix = "INF_APP_CONNECTION_GITHUB_RADAR_APP_"

func init() {
	registry.Register(registry.Definition{
		App: provider, Methods: []registry.Method{{
			Method: github.AppMethod, Name: "GitHub App",
			Credentials: credschema.Object{Fields: []credschema.Field{
				{Name: "code", Trim: true, Min: 1, MinMsg: "GitHub Radar App code required"},
				{Name: "installationId", Min: 1, MinMsg: "GitHub Radar App Installation ID required"},
			}},
		}},
		OptionExtras: func(env registry.Env) map[string]any {
			if slug := env[prefix+"SLUG"]; slug != "" {
				return map[string]any{"appClientSlug": slug}
			}
			return nil
		},
		Validate: validate, Routes: registerLookups,
	})
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	env, err := deps.Env(ctx)
	if err != nil {
		return nil, err
	}
	code := in.Credentials.String("code")
	token, err := github.ExchangeCode(ctx, deps, provider, "github.com", env[prefix+"CLIENT_ID"], env[prefix+"CLIENT_SECRET"], code)
	if err != nil {
		return nil, err
	}
	installation := in.Credentials.String("installationId")
	if err := github.CheckInstallation(ctx, deps, "https://api.github.com", token, installation, false); err != nil {
		return nil, err
	}
	return models.Credentials{"installationId": installation}, nil
}

type response struct {
	Repositories []github.RadarRepo `json:"repositories"`
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, response]{
		Method: http.MethodGet, Path: "/{connectionId}/repositories", OperationID: "listGitHubRadarRepositories",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*response, error) {
			c, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			base, token, err := github.AppSession(ctx, deps.Deps, provider, c)
			if err != nil {
				return nil, err
			}
			items, err := github.RadarRepositories(ctx, deps.Deps, base, token)
			return &response{Repositories: items}, err
		},
	})
}
