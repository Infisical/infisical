package azureentraid

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/azureauth"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const provider = models.ProviderAzureEntraId

var client = azureauth.Client{Scope: azureauth.Graph + "/.default"}
var invalidSearch = regexp.MustCompile(`[^a-zA-Z0-9 -]`)

type request struct {
	ConnectionID string  `path:"connectionId"`
	Search       *string `query:"search"`
}

type principal struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName"`
	AppID       string `json:"appId"`
}

type response struct {
	ServicePrincipals []principal `json:"servicePrincipals"`
}

func init() {
	d := client.Definition(provider, azureauth.SecretMethod(), azureauth.ManagedMethod())
	d.Routes = routes
	registry.Register(d)
}

func routes(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[request, response]{
		Method: http.MethodGet, Path: "/{connectionId}/scim-service-principals", OperationID: "listAzureEntraIdScimServicePrincipals",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *request) (*response, error) {
			lookup := registry.LookupRequest{ConnectionID: req.ConnectionID}
			conn, err := lookup.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			token, err := client.Token(ctx, deps, conn)
			if err != nil {
				return nil, err
			}
			var search string
			if req.Search != nil {
				search = invalidSearch.ReplaceAllString(strings.TrimSpace(*req.Search), "")
			}
			return list(ctx, deps.Deps, token, search)
		},
	})
}

func list(ctx context.Context, deps *registry.Deps, token, search string) (*response, error) {
	base := azureauth.Graph + "/v1.0/servicePrincipals"
	query := url.Values{"$top": {"5"}, "$select": {"id,displayName,appId"}}
	if search != "" {
		query.Set("$filter", "startswith(displayName,'"+search+"')")
	}
	authorization := "Bearer " + token
	var page struct {
		Value []principal `json:"value"`
	}
	if err := azureauth.Get(ctx, deps, base+"?"+query.Encode(), authorization, &page); err != nil {
		return nil, errutil.BadRequest("Failed to list service principals from Microsoft Graph: %s", azureauth.ErrorDetail(err))
	}
	out := &response{ServicePrincipals: []principal{}}
	for _, item := range page.Value {
		var jobs struct {
			Value []any `json:"value"`
		}
		if err := azureauth.Get(ctx, deps, base+"/"+url.PathEscape(item.ID)+"/synchronization/jobs", authorization, &jobs); err == nil && len(jobs.Value) != 0 {
			out.ServicePrincipals = append(out.ServicePrincipals, item)
		}
	}
	return out, nil
}
