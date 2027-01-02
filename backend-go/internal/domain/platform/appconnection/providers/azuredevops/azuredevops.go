package azuredevops

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/url"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/azureauth"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const provider = models.ProviderAzureDevOps

var client = azureauth.Client{Scope: "https://app.vssps.visualstudio.com/.default", EnvPrefix: "INF_APP_CONNECTION_AZURE_DEVOPS"}

type project struct {
	Name  string `json:"name"`
	ID    string `json:"id"`
	AppID string `json:"appId"`
}

type response struct {
	Projects []project `json:"projects"`
}

func init() {
	org := credschema.Required("orgName", "Organization name required")
	pat := registry.Method{Method: azureauth.AccessToken, Name: "Access Token", Sanitized: []string{"orgName"},
		Credentials: credschema.Object{Fields: []credschema.Field{credschema.Required("accessToken", "Access Token required"), org}}}
	d := client.Definition(provider, azureauth.OAuthMethod(false, org), pat, azureauth.SecretMethod(org), azureauth.ManagedMethod(org))
	d.Validate, d.Routes = validate, routes
	registry.Register(d)
}

func projectsURL(org, query string) string {
	return "https://dev.azure.com/" + url.PathEscape(org) + "/_apis/projects?" + query
}

func basic(user, token string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+token))
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	org := in.Credentials.String("orgName")
	if in.Method == azureauth.AccessToken {
		err := azureauth.Get(ctx, deps, projectsURL(org, "api-version=7.2-preview.2&$top=1"), basic("", in.Credentials.String("accessToken")), nil)
		if err != nil {
			return nil, errutil.BadRequest("Failed to validate access token for organization '%s': %s", org, azureauth.ErrorDetail(err))
		}
		return in.Credentials, nil
	}
	out, err := client.Validate(ctx, deps, in)
	if err != nil {
		if in.Method == azureauth.ClientSecret {
			return nil, errutil.BadRequest("Failed to authenticate with Azure DevOps using client credentials: %s", azureauth.TokenErrorDetail(err))
		}
		return nil, err
	}
	if in.Method == azureauth.OAuth || out.String("accessToken") == "" {
		return out, nil
	}
	if err := azureauth.Get(ctx, deps, projectsURL(org, "api-version=7.2-preview.2&$top=1"), "Bearer "+out.String("accessToken"), nil); err != nil {
		kind := "client credentials"
		if in.Method == azureauth.ManagedIdentity {
			kind = "the managed identity"
		}
		return nil, errutil.BadRequest("Failed to authenticate with Azure DevOps using %s: %s", kind, azureauth.ErrorDetail(err))
	}
	return out, nil
}

func routes(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, response]{
		Method: http.MethodGet, Path: "/{connectionId}/projects", OperationID: "listAzureDevOpsProjects",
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
			authorization := "Bearer " + token
			if conn.Method == azureauth.AccessToken {
				authorization = basic("user", token)
			}
			var page struct {
				Value []project `json:"value"`
			}
			if err := azureauth.Get(ctx, deps.Deps, projectsURL(conn.Credentials.String("orgName"), "api-version=7.1"), authorization, &page); err != nil {
				return nil, errutil.InternalServer("Failed to list Azure DevOps projects")
			}
			projects := append([]project{}, page.Value...)
			for i := range projects {
				projects[i].AppID = projects[i].ID
			}
			return &response{Projects: projects}, nil
		},
	})
}
