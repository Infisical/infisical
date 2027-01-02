package gitlab

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type searchRequest struct {
	ConnectionID string `path:"connectionId"`
	Search       string `query:"search"`
	Limit        *int   `query:"limit" validate:"omitempty,min=1,max=100"`
}

func (r *searchRequest) query() url.Values {
	q := url.Values{"pagination": {"offset"}}
	if search := strings.TrimSpace(r.Search); search != "" {
		q.Set("search", search)
	}
	if r.Limit != nil {
		q.Set("per_page", strconv.Itoa(*r.Limit))
	}
	return q
}

func checkSearch(_ context.Context, req *searchRequest) error {
	if err := registry.ValidateLookupID(req.ConnectionID); err != nil {
		return err
	}
	req.Search = strings.TrimSpace(req.Search)
	if len(req.Search) > 255 {
		return errutil.Invalid("String must contain at most 255 character(s)", "search")
	}
	return nil
}

type project struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}
type group struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	FullName string `json:"fullName"`
	FullPath string `json:"fullPath"`
}
type account struct {
	ID       string `json:"id"`
	Username string `json:"username"`
	Name     string `json:"name"`
}

func listError(err error, resource string) error {
	if registry.ResponseStatus(err) == http.StatusTooManyRequests {
		return errutil.RateLimit("GitLab rate limit reached while loading %s. Wait a moment and try again.", resource)
	}
	return nil
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	modes := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	route.Register(r, route.Route[searchRequest, []project]{
		Method: http.MethodGet, Path: "/{connectionId}/projects", OperationID: "listGitLabProjects", Auth: modes, RateLimit: route.ReadLimit, Validate: checkSearch,
		Handler: func(ctx context.Context, req *searchRequest) (*[]project, error) {
			out := []project{}
			lookup := registry.LookupRequest{ConnectionID: req.ConnectionID}
			connection, err := lookup.Connect(ctx, deps, provider)
			if err != nil {
				return &out, listError(err, "projects")
			}
			c, err := authenticatedClient(ctx, deps, connection)
			if err != nil {
				return &out, listError(err, "projects")
			}
			q := req.query()
			for _, key := range []string{"archived", "include_pending_delete", "include_hidden", "imported"} {
				q.Set(key, "false")
			}
			q.Set("membership", "true")
			q.Set("search_namespaces", strconv.FormatBool(q.Has("search")))
			var found []struct {
				ID   json.Number
				Path string `json:"path_with_namespace"`
			}
			if _, err = c.get(ctx, deps.Deps, "/projects", q, &found); err != nil {
				return &out, listError(err, "projects")
			}
			for _, item := range found {
				out = append(out, project{ID: item.ID.String(), Name: item.Path})
			}
			return &out, nil
		},
	})
	route.Register(r, route.Route[searchRequest, []group]{
		Method: http.MethodGet, Path: "/{connectionId}/groups", OperationID: "listGitLabGroups", Auth: modes, RateLimit: route.ReadLimit, Validate: checkSearch,
		Handler: func(ctx context.Context, req *searchRequest) (*[]group, error) {
			out := []group{}
			lookup := registry.LookupRequest{ConnectionID: req.ConnectionID}
			connection, err := lookup.Connect(ctx, deps, provider)
			if err != nil || (connection.Method == accessToken && connection.Credentials["accessTokenType"] == "project") {
				return &out, listError(err, "groups")
			}
			c, err := authenticatedClient(ctx, deps, connection)
			if err != nil {
				return &out, listError(err, "groups")
			}
			q := req.query()
			q.Set("order_by", "name")
			q.Set("sort", "asc")
			q.Set("min_access_level", "50")
			var found []struct {
				ID       json.Number
				Name     string
				FullName string `json:"full_name"`
				FullPath string `json:"full_path"`
			}
			if _, err = c.get(ctx, deps.Deps, "/groups", q, &found); err != nil {
				return &out, listError(err, "groups")
			}
			for _, item := range found {
				out = append(out, group{ID: item.ID.String(), Name: item.Name, FullName: item.FullName, FullPath: item.FullPath})
			}
			return &out, nil
		},
	})
	route.Register(r, route.Route[accountsRequest, []account]{
		Method: http.MethodGet, Path: "/{connectionId}/groups/{groupId}/service-accounts", OperationID: "listGitLabGroupServiceAccounts", Auth: modes, RateLimit: route.ReadLimit,
		Validate: func(_ context.Context, req *accountsRequest) error {
			req.GroupID = strings.TrimSpace(req.GroupID)
			if !groupIDPattern.MatchString(req.GroupID) {
				return errutil.Invalid("Group ID must be a numeric GitLab group ID", "groupId")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *accountsRequest) (*[]account, error) {
			lookup := registry.LookupRequest{ConnectionID: req.ConnectionID}
			connection, err := lookup.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			c, err := authenticatedClient(ctx, deps, connection)
			if err != nil {
				return nil, err
			}
			return listServiceAccounts(ctx, deps.Deps, c, req.GroupID)
		},
	})
}

type accountsRequest struct {
	ConnectionID string `path:"connectionId"`
	GroupID      string `path:"groupId"`
}

var groupIDPattern = regexp.MustCompile(`^[0-9]{1,20}$`)

func listServiceAccounts(ctx context.Context, deps *registry.Deps, c client, groupID string) (*[]account, error) {
	var user struct{ ID json.Number }
	if _, err := c.get(ctx, deps, "/user", nil, &user); err != nil {
		return nil, accountsError(err, groupID)
	}
	page := "1"
	out := []account{}
	for i := 0; i < 50 && page != ""; i++ {
		q := url.Values{"page": {page}, "per_page": {"100"}, "order_by": {"username"}, "sort": {"asc"}}
		var found []struct {
			ID       json.Number
			Username string
			Name     string
		}
		h, err := c.get(ctx, deps, "/groups/"+groupID+"/service_accounts", q, &found)
		if err != nil {
			return nil, accountsError(err, groupID)
		}
		for _, item := range found {
			if item.ID != user.ID {
				out = append(out, account{ID: item.ID.String(), Username: item.Username, Name: item.Name})
			}
		}
		page = h.Get("X-Next-Page")
	}
	return &out, nil
}

func accountsError(err error, groupID string) error {
	switch registry.ResponseStatus(err) {
	case http.StatusTooManyRequests:
		return listError(err, "service accounts")
	case http.StatusForbidden:
		return errutil.BadRequest("The GitLab connection cannot list the service accounts of group '%s'. The connection's user needs the Owner role on the group.", groupID)
	default:
		return errutil.BadRequest("Failed to list the service accounts of GitLab group '%s': %s", groupID, gitLabStatus(err))
	}
}

func gitLabStatus(err error) string {
	if status := registry.ResponseStatus(err); status != 0 {
		return "GitLab responded with status " + strconv.Itoa(status)
	}
	return "Unknown error"
}
