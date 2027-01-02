package github

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type owner struct {
	ID    int64  `json:"id"`
	Login string `json:"login"`
}
type repo struct {
	ID    int64  `json:"id"`
	Name  string `json:"name"`
	Owner owner  `json:"owner"`
}
type remoteRepo struct {
	ID       int64
	Name     string
	FullName string `json:"full_name"`
	Owner    struct {
		owner
		Type string
	}
	Permissions struct{ Admin bool }
}
type environment struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}
type repositoriesResponse struct {
	Repositories []repo `json:"repositories"`
}
type organizationsResponse struct {
	Organizations []owner `json:"organizations"`
}
type environmentsResponse struct {
	Environments []environment `json:"environments"`
}
type environmentRequest struct {
	ConnectionID string `path:"connectionId"`
	Repository   string `query:"repo"`
	Owner        string `query:"owner"`
}

func AppSession(ctx context.Context, deps *registry.Deps, app models.Provider, c *models.Revealed) (base, token string, err error) {
	id := appIdentity(c.Credentials)
	resolved, err := deps.ResolveGitHubApp(ctx, app, id, c.OrgID, c.ProjectID)
	if err != nil {
		return "", "", err
	}
	instance := instanceFor(c.Credentials)
	if id != nil {
		instance = resolved.InstanceType
	}
	installation := c.Credentials.String("installationId")
	return registry.NewGitHubAppClient(deps.HTTPClient, deps.Cloud).InstallationToken(ctx, resolved, instance, installation)
}

func apiSession(ctx context.Context, deps *registry.Deps, c *models.Revealed) (base, token string, err error) {
	if c.GatewayID != nil || c.GatewayPoolID != nil {
		return "", "", errutil.NotImplemented("GitHub connections through a gateway are not available in this build yet")
	}
	if c.Method == AppMethod {
		return AppSession(ctx, deps, provider, c)
	}
	name := "accessToken"
	if c.Method == pat {
		name = "personalAccessToken"
	}
	base, err = registry.GitHubAPIBase(hostFor(c.Credentials), instanceFor(c.Credentials))
	return base, c.Credentials.String(name), err
}

func pages[T, R any](ctx context.Context, deps *registry.Deps, base, token, path string, pick func(R) []T) ([]T, error) {
	initial := base + path + "?per_page=100"
	next := initial
	origin, err := url.Parse(base)
	if err != nil {
		return nil, err
	}
	last := 0
	out := []T{}
	for i := 1; next != "" && i <= 1000; i++ {
		u, err := url.Parse(next)
		if err != nil || u.Scheme != origin.Scheme || u.Host != origin.Host || u.User != nil {
			return nil, errutil.BadRequest("Invalid GitHub pagination URL")
		}
		var body R
		h, err := registry.REST(ctx, deps, http.MethodGet, next, headers(token), nil, &body)
		if err != nil {
			return nil, err
		}
		out = append(out, pick(body)...)
		var pagesNext string
		for part := range strings.SplitSeq(h.Get("Link"), ",") {
			link, rel, ok := strings.Cut(part, ";")
			if !ok {
				continue
			}
			link = strings.Trim(strings.TrimSpace(link), "<>")
			switch strings.TrimSpace(rel) {
			case `rel="next"`:
				pagesNext = link
			case `rel="last"`:
				if i == 1 {
					if lastURL, err := url.Parse(link); err == nil {
						if page, err := strconv.Atoi(lastURL.Query().Get("page")); err == nil {
							last = page
						}
					}
				}
			}
		}
		next = pagesNext
		if last > 0 {
			next = ""
			if i < last {
				next = initial + "&page=" + strconv.Itoa(i+1)
			}
		}
	}
	return out, nil
}

func appRepositories(ctx context.Context, deps *registry.Deps, base, token string) ([]remoteRepo, error) {
	type response struct{ Repositories []remoteRepo }
	return pages(ctx, deps, base, token, "/installation/repositories", func(r response) []remoteRepo { return r.Repositories })
}

type RadarRepo struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

func RadarRepositories(ctx context.Context, deps *registry.Deps, base, token string) ([]RadarRepo, error) {
	items, err := appRepositories(ctx, deps, base, token)
	if err != nil {
		return nil, err
	}
	out := make([]RadarRepo, 0, len(items))
	for _, item := range items {
		out = append(out, RadarRepo{ID: item.ID, Name: item.FullName})
	}
	return out, nil
}

func repositories(ctx context.Context, deps *registry.Deps, c *models.Revealed, base, token string) ([]repo, error) {
	var items []remoteRepo
	var err error
	if c.Method == AppMethod {
		items, err = appRepositories(ctx, deps, base, token)
	} else {
		items, err = pages(ctx, deps, base, token, "/user/repos", func(r []remoteRepo) []remoteRepo { return r })
	}
	if err != nil {
		return nil, err
	}
	out := make([]repo, 0, len(items))
	for _, item := range items {
		if c.Method == AppMethod || item.Permissions.Admin {
			out = append(out, repo{ID: item.ID, Name: item.Name, Owner: item.Owner.owner})
		}
	}
	return out, nil
}

func organizations(ctx context.Context, deps *registry.Deps, c *models.Revealed, base, token string) ([]owner, error) {
	if c.Method != AppMethod {
		return pages(ctx, deps, base, token, "/user/orgs", func(r []owner) []owner { return r })
	}
	items, err := appRepositories(ctx, deps, base, token)
	if err != nil {
		return nil, err
	}
	unique := map[int64]owner{}
	var ids []int64
	for _, item := range items {
		if item.Owner.Type == "Organization" {
			if _, ok := unique[item.Owner.ID]; !ok {
				ids = append(ids, item.Owner.ID)
			}
			unique[item.Owner.ID] = item.Owner.owner
		}
	}
	slices.Sort(ids)
	out := make([]owner, 0, len(ids))
	for _, id := range ids {
		out = append(out, unique[id])
	}
	return out, nil
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	modes := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	route.Register(r, route.Route[registry.LookupRequest, repositoriesResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/repositories", OperationID: "listGitHubRepositories", Auth: modes, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*repositoriesResponse, error) {
			c, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			base, token, err := apiSession(ctx, deps.Deps, c)
			if err != nil {
				return nil, err
			}
			items, err := repositories(ctx, deps.Deps, c, base, token)
			return &repositoriesResponse{Repositories: items}, err
		},
	})
	route.Register(r, route.Route[registry.LookupRequest, organizationsResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/organizations", OperationID: "listGitHubOrganizations", Auth: modes, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*organizationsResponse, error) {
			c, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			base, token, err := apiSession(ctx, deps.Deps, c)
			if err != nil {
				return nil, err
			}
			items, err := organizations(ctx, deps.Deps, c, base, token)
			return &organizationsResponse{Organizations: items}, err
		},
	})
	route.Register(r, route.Route[environmentRequest, environmentsResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/environments", OperationID: "listGitHubEnvironments", Auth: modes, RateLimit: route.ReadLimit,
		Validate: func(_ context.Context, req *environmentRequest) error {
			if req.Repository == "" {
				return errutil.Invalid("Repository name is required", "repo")
			}
			if req.Owner == "" {
				return errutil.Invalid("Repository owner name is required", "owner")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *environmentRequest) (*environmentsResponse, error) {
			lookup := registry.LookupRequest{ConnectionID: req.ConnectionID}
			c, err := lookup.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			base, token, err := apiSession(ctx, deps.Deps, c)
			if err != nil {
				return nil, err
			}
			path := "/repos/" + url.PathEscape(req.Owner) + "/" + url.PathEscape(req.Repository) + "/environments"
			type response struct{ Environments []environment }
			items, err := pages(ctx, deps.Deps, base, token, path, func(r response) []environment { return r.Environments })
			if registry.ResponseStatus(err) == http.StatusNotFound {
				return &environmentsResponse{Environments: []environment{}}, nil
			}
			return &environmentsResponse{Environments: items}, err
		},
	})
}
