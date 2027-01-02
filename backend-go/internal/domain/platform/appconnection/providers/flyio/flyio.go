package flyio

import (
	"context"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/superfly/graphql"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const provider = models.ProviderFlyio

var accessTokenPrefix = regexp.MustCompile("^FlyV1")

func init() {
	registry.Register(registry.Definition{
		App: provider, OptionName: "Fly.io",
		Methods: []registry.Method{{
			Method: "access-token", Name: "Access Token",
			Credentials: credschema.Object{Fields: []credschema.Field{{
				Name: "accessToken", Trim: true, Min: 1, MinMsg: "Access Token required", Max: 1000,
				Pattern: accessTokenPrefix, PatternMsg: "Token must start with 'FlyV1'",
			}}},
		}},
		Validate: validate, Routes: registerLookups,
	})
}

func query(ctx context.Context, deps *registry.Deps, credentials models.Credentials, document string, result any) error {
	token, _ := credentials["accessToken"].(string)
	client := graphql.NewClient("https://api.fly.io/graphql", graphql.WithHTTPClient(deps.HTTPClient))
	req := graphql.NewRequest(document)
	req.Header.Set("Authorization", "Bearer "+token)
	return client.Run(ctx, req, result)
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	var data *struct {
		Viewer *struct {
			ID    *string
			Email string
		}
	}
	if err := query(ctx, deps, in.Credentials, "query { viewer { id email } }", &data); err != nil {
		if status, ok := strings.CutPrefix(err.Error(), "server returned a non-200 status code: "); ok {
			if code, parseErr := strconv.Atoi(status); parseErr == nil {
				return nil, errutil.BadRequest("Failed to validate credentials: Request failed with status code %d", code)
			}
		}
		return nil, errutil.BadRequest("Unable to validate connection: verify credentials")
	}
	if data == nil {
		return nil, errutil.BadRequest("Unable to validate connection: verify credentials")
	}
	return in.Credentials, nil
}

type app struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, []app]{
		Method: http.MethodGet, Path: "/{connectionId}/apps", OperationID: "listFlyioApps",
		RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*[]app, error) {
			connection, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			var data struct {
				Apps struct{ Nodes []app }
			}
			const document = "query GetApps { apps { nodes { id name hostname status organization { id slug } currentRelease { version status createdAt } } } }"
			if err := query(ctx, deps.Deps, connection.Credentials, document, &data); err != nil {
				deps.Logger.WarnContext(ctx, "Failed to establish connection with fly.io")
				data.Apps.Nodes = nil
			}
			items := append([]app{}, data.Apps.Nodes...)
			return &items, nil
		},
	})
}
