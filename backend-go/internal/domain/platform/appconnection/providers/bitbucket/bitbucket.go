package bitbucket

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	provider = models.ProviderBitbucket
	apiBase  = "https://api.bitbucket.org/2.0"
)

var emailPattern = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)

func init() {
	registry.Register(registry.Definition{
		App: provider, Methods: []registry.Method{{
			Method: "api-token", Name: "API Token", Sanitized: []string{"email"},
			Credentials: credschema.Object{Fields: []credschema.Field{
				{Name: "apiToken", Trim: true, Min: 1, MinMsg: "API Token required", Max: 255},
				{Name: "email", Trim: true, Min: 1, MinMsg: "Email required", Max: 255, Pattern: emailPattern, PatternMsg: "Invalid email"},
			}},
		}},
		Validate: validate, Routes: registerLookups,
	})
}

func headers(credentials models.Credentials) http.Header {
	email, _ := credentials["email"].(string)
	token, _ := credentials["apiToken"].(string)
	return http.Header{"Authorization": {"Basic " + base64.StdEncoding.EncodeToString([]byte(email+":"+token))}, "Accept": {"application/json"}}
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	if _, err := registry.REST(ctx, deps, http.MethodGet, apiBase+"/user", headers(in.Credentials), nil, nil); err != nil {
		return nil, registry.RESTError(err, "Failed to validate credentials", "Unable to validate connection: verify credentials")
	}
	return in.Credentials, nil
}

type workspace struct {
	Slug string `json:"slug"`
}
type repository struct {
	Slug     string `json:"slug"`
	FullName string `json:"full_name"`
	UUID     string `json:"uuid"`
}
type environment struct {
	Slug string `json:"slug"`
	Name string `json:"name"`
	UUID string `json:"uuid"`
}
type workspacesResponse struct {
	Workspaces []workspace `json:"workspaces"`
}
type repositoriesResponse struct {
	Repositories []repository `json:"repositories"`
}
type environmentsResponse struct {
	Environments []environment `json:"environments"`
}

type workspacesRequest struct {
	ConnectionID string `path:"connectionId"`
	Search       string `query:"search"`
}
type repositoriesRequest struct {
	ConnectionID  string `path:"connectionId"`
	WorkspaceSlug string `query:"workspaceSlug" validate:"required,max=255"`
	Search        string `query:"search"`
}
type environmentsRequest struct {
	ConnectionID   string `path:"connectionId"`
	WorkspaceSlug  string `query:"workspaceSlug" validate:"required,max=255"`
	RepositorySlug string `query:"repositorySlug" validate:"required,max=255"`
}

func searchQuery(field, search string) url.Values {
	q := url.Values{"pagelen": {"100"}}
	if search = strings.TrimSpace(search); search != "" {
		q.Set("q", field+" ~ \""+strings.ReplaceAll(search, "\"", "")+"\"")
	}
	return q
}

type page[T any] struct {
	Values []T    `json:"values"`
	Next   string `json:"next"`
}

func listPage[T any](ctx context.Context, deps *registry.RouteDeps, h http.Header, endpoint string) (page[T], error) {
	var out page[T]
	_, err := registry.REST(ctx, deps.Deps, http.MethodGet, endpoint, h, nil, &out)
	if registry.ResponseStatus(err) == http.StatusTooManyRequests {
		return out, errutil.BadRequest("Request to Bitbucket was blocked due to rate limiting. Bitbucket's rate limit window is 1 hour. Please try again later.")
	}
	return out, err
}

func lookupHeaders(ctx context.Context, deps *registry.RouteDeps, id string) (http.Header, error) {
	lookup := registry.LookupRequest{ConnectionID: id}
	c, err := lookup.Connect(ctx, deps, provider)
	if err != nil {
		return nil, err
	}
	return headers(c.Credentials), nil
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	modes := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	route.Register(r, route.Route[workspacesRequest, workspacesResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/workspaces", OperationID: "listBitbucketWorkspaces", Auth: modes, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *workspacesRequest) (*workspacesResponse, error) {
			h, err := lookupHeaders(ctx, deps, req.ConnectionID)
			if err != nil {
				return nil, err
			}
			path := apiBase + "/user/workspaces?" + searchQuery("slug", req.Search).Encode()
			found, err := listPage[struct{ Workspace workspace }](ctx, deps, h, path)
			if err != nil {
				return nil, err
			}
			out := make([]workspace, 0, len(found.Values))
			for _, item := range found.Values {
				out = append(out, item.Workspace)
			}
			return &workspacesResponse{Workspaces: out}, nil
		},
	})
	route.Register(r, route.Route[repositoriesRequest, repositoriesResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/repositories", OperationID: "listBitbucketRepositories", Auth: modes, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *repositoriesRequest) (*repositoriesResponse, error) {
			h, err := lookupHeaders(ctx, deps, req.ConnectionID)
			if err != nil {
				return nil, err
			}
			q := searchQuery("name", req.Search)
			q.Set("sort", "slug")
			found, err := listPage[repository](ctx, deps, h, apiBase+"/repositories/"+url.PathEscape(req.WorkspaceSlug)+"?"+q.Encode())
			if err != nil {
				return nil, err
			}
			return &repositoriesResponse{Repositories: append([]repository{}, found.Values...)}, nil
		},
	})
	route.Register(r, route.Route[environmentsRequest, environmentsResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/environments", OperationID: "listBitbucketEnvironments", Auth: modes, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *environmentsRequest) (*environmentsResponse, error) {
			h, err := lookupHeaders(ctx, deps, req.ConnectionID)
			if err != nil {
				return nil, err
			}
			next := apiBase + "/repositories/" + url.PathEscape(req.WorkspaceSlug) + "/" + url.PathEscape(req.RepositorySlug) + "/environments?pagelen=100"
			out := []environment{}
			for i := 0; i < 10 && next != ""; i++ {
				u, err := url.Parse(next)
				if err != nil || u.Scheme != "https" || u.Host != "api.bitbucket.org" || u.User != nil {
					return nil, errutil.BadRequest("Invalid Bitbucket pagination URL")
				}
				found, err := listPage[environment](ctx, deps, h, next)
				if err != nil {
					return nil, err
				}
				out = append(out, found.Values...)
				next = found.Next
			}
			return &environmentsResponse{Environments: out}, nil
		},
	})
}
