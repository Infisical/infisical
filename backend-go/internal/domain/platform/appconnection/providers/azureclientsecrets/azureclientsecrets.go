package azureclientsecrets

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/azureauth"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const provider = models.ProviderAzureClientSecrets

var client = azureauth.Client{Scope: azureauth.Graph + "/.default", OAuthScope: "openid offline_access " + azureauth.Graph + "/.default", EnvPrefix: "INF_APP_CONNECTION_AZURE_CLIENT_SECRETS"}

type application struct {
	Name  string `json:"name"`
	ID    string `json:"id"`
	AppID string `json:"appId"`
}

type response struct {
	Clients []application `json:"clients"`
}

func init() {
	d := client.Definition(provider, azureauth.OAuthMethod(false), azureauth.SecretMethod(), azureauth.CertificateMethod(), azureauth.ManagedMethod())
	d.Routes = routes
	registry.Register(d)
}

func routes(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, response]{
		Method: http.MethodGet, Path: "/{connectionId}/clients", OperationID: "listAzureClientSecretsClients",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*response, error) {
			conn, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			token, err := client.Token(ctx, deps, conn)
			if err != nil {
				return nil, err
			}
			return list(ctx, deps.Deps, token)
		},
	})
}

func list(ctx context.Context, deps *registry.Deps, token string) (*response, error) {
	out := &response{Clients: []application{}}
	seen := map[string]bool{}
	for endpoint := azureauth.Graph + "/v1.0/applications"; endpoint != ""; {
		if !strings.HasPrefix(endpoint, azureauth.Graph+"/") || seen[endpoint] {
			return nil, errutil.BadRequest("Invalid nextLink URL from Microsoft Graph")
		}
		seen[endpoint] = true
		var page struct {
			Value []struct {
				ID    string `json:"id"`
				Name  string `json:"displayName"`
				AppID string `json:"appId"`
			} `json:"value"`
			Next string `json:"@odata.nextLink"`
		}
		if err := azureauth.Get(ctx, deps, endpoint, "Bearer "+token, &page); err != nil {
			return nil, errutil.InternalServer("Failed to list Azure client applications")
		}
		for _, item := range page.Value {
			out.Clients = append(out.Clients, application{Name: item.Name, ID: item.ID, AppID: item.AppID})
		}
		endpoint = page.Next
	}
	return out, nil
}

// Token returns a Microsoft Graph access token for the connection, refreshing and saving it when it expires.
func Token(ctx context.Context, deps *registry.RouteDeps, conn *models.Revealed) (string, error) {
	return client.Token(ctx, deps, conn)
}
