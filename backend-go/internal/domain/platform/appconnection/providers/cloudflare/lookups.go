package cloudflare

import (
	"context"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/cloudflare/cloudflare-go/v6/option"

	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	perPage  = 50
	maxPages = 100
)

var scriptIDPattern = regexp.MustCompile("^[a-z0-9]([a-z0-9-]*[a-z0-9])?$")

type namedResource struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type script struct {
	ID string `json:"id"`
}

type permissionGroup struct {
	namedResource
	Scopes []string `json:"scopes"`
}

type bucket struct {
	Name         string `json:"name"`
	Jurisdiction string `json:"jurisdiction" enum:"default,eu,fedramp"`
}

type listEnvelope[T any] struct {
	Result T `json:"result"`
	Info   struct {
		TotalPages *int   `json:"total_pages"`
		TotalCount int    `json:"total_count"`
		Cursor     string `json:"cursor"`
	} `json:"result_info"`
}

func cloudflareList[T any](ctx context.Context, c client, path string, paginate bool) ([]T, error) {
	out := []T{}
	totalPages := 1
	for page := 1; page <= totalPages && page <= maxPages; page++ {
		var outPage listEnvelope[[]T]
		var opts []option.RequestOption
		if paginate {
			opts = append(opts, option.WithQuery("page", strconv.Itoa(page)), option.WithQuery("per_page", strconv.Itoa(perPage)))
		}
		if err := c.sdk.Get(ctx, path, nil, &outPage, opts...); err != nil {
			return nil, err
		}
		out = append(out, outPage.Result...)
		if paginate {
			totalPages = (outPage.Info.TotalCount + perPage - 1) / perPage
			if outPage.Info.TotalPages != nil {
				totalPages = *outPage.Info.TotalPages
			}
		}
	}
	return out, nil
}

func (c client) buckets(ctx context.Context, jurisdiction string) ([]bucket, error) {
	out := []bucket{}
	cursor := ""
	for page := 0; page < maxPages; page++ {
		var response listEnvelope[struct {
			Buckets []bucket `json:"buckets"`
		}]
		opts := []option.RequestOption{option.WithQuery("per_page", "1000"), option.WithHeader("cf-r2-jurisdiction", jurisdiction)}
		if cursor != "" {
			opts = append(opts, option.WithQuery("cursor", cursor))
		}
		if err := c.sdk.Get(ctx, c.accountPath()+"/r2/buckets", nil, &response, opts...); err != nil {
			return nil, err
		}
		for _, item := range response.Result.Buckets {
			if item.Jurisdiction == "" {
				item.Jurisdiction = jurisdiction
			}
			out = append(out, item)
		}
		cursor = response.Info.Cursor
		if cursor == "" {
			break
		}
	}
	return out, nil
}

func registerList[T any](r *route.Router, deps *registry.RouteDeps, path, operation string, fetch func(context.Context, client) ([]T, error)) {
	route.Register(r, route.Route[registry.LookupRequest, []T]{
		Method: http.MethodGet, Path: "/{connectionId}/" + path, OperationID: operation,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*[]T, error) {
			connection, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			items, err := fetch(ctx, newClient(deps.Deps, connection.Credentials))
			if err != nil {
				deps.Logger.WarnContext(ctx, "Cloudflare lookup failed")
				if path == "cloudflare-secrets-stores" {
					return nil, errutil.BadRequest("Failed to list Cloudflare Secrets Stores: %s", errorMessage(err))
				}
				items = []T{}
			}
			return &items, nil
		},
	})
}

type previewsRequest struct {
	ConnectionID string `path:"connectionId"`
	ScriptID     string `path:"scriptId"`
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	registerList(r, deps, "cloudflare-pages-projects", "listCloudflarePagesProjects", func(ctx context.Context, c client) ([]namedResource, error) {
		return cloudflareList[namedResource](ctx, c, c.accountPath()+"/pages/projects", false)
	})
	registerList(r, deps, "cloudflare-workers-scripts", "listCloudflareWorkersScripts", func(ctx context.Context, c client) ([]script, error) {
		return cloudflareList[script](ctx, c, c.accountPath()+"/workers/scripts", false)
	})
	registerList(r, deps, "cloudflare-secrets-stores", "listCloudflareSecretsStores", func(ctx context.Context, c client) ([]namedResource, error) {
		return cloudflareList[namedResource](ctx, c, c.accountPath()+"/secrets_store/stores", true)
	})
	registerList(r, deps, "cloudflare-zones", "listCloudflareZones", func(ctx context.Context, c client) ([]namedResource, error) {
		return cloudflareList[namedResource](ctx, c, "zones", true)
	})
	registerList(r, deps, "cloudflare-permission-groups", "listCloudflarePermissionGroups", func(ctx context.Context, c client) ([]permissionGroup, error) {
		groups, err := cloudflareList[permissionGroup](ctx, c, c.accountPath()+"/tokens/permission_groups", false)
		for i := range groups {
			if groups[i].Scopes == nil {
				groups[i].Scopes = []string{}
			}
		}
		return groups, err
	})
	registerList(r, deps, "cloudflare-r2-buckets", "listCloudflareR2Buckets", func(ctx context.Context, c client) ([]bucket, error) {
		jurisdictions := [...]string{"default", "eu", "fedramp"}
		var records [len(jurisdictions)][]bucket
		var wg sync.WaitGroup
		for i, jurisdiction := range jurisdictions {
			wg.Go(func() {
				buckets, err := c.buckets(ctx, jurisdiction)
				if err == nil {
					records[i] = buckets
				}
			})
		}
		wg.Wait()
		out := []bucket{}
		for _, found := range records {
			out = append(out, found...)
		}
		return out, nil
	})
	route.Register(r, route.Route[previewsRequest, []namedResource]{
		Method: http.MethodGet, Path: "/{connectionId}/cloudflare-workers-scripts/{scriptId}/previews",
		OperationID: "listCloudflareWorkersPreviews", Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *previewsRequest) (*[]namedResource, error) {
			scriptID := strings.TrimSpace(req.ScriptID)
			switch {
			case scriptID == "":
				return nil, &errutil.ValidationError{Issues: []errutil.Issue{{Code: "too_small", Message: "Script ID is required", Path: []any{"scriptId"}}}}
			case len(scriptID) > 64:
				return nil, &errutil.ValidationError{Issues: []errutil.Issue{{Code: "too_big", Message: "String must contain at most 64 character(s)", Path: []any{"scriptId"}}}}
			case !scriptIDPattern.MatchString(scriptID):
				return nil, errutil.Invalid("Invalid script ID format", "scriptId")
			}
			lookup := registry.LookupRequest{ConnectionID: req.ConnectionID}
			connection, err := lookup.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			c := newClient(deps.Deps, connection.Credentials)
			items, err := cloudflareList[namedResource](ctx, c, c.accountPath()+"/workers/workers/"+scriptID+"/previews", true)
			if err != nil {
				deps.Logger.WarnContext(ctx, "Cloudflare preview lookup failed")
				items = []namedResource{}
			}
			return &items, nil
		},
	})
}
