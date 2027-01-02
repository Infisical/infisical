package circleci

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const provider = models.ProviderCircleCI

func init() {
	registry.Register(registry.Definition{
		App: provider,
		Methods: []registry.Method{{
			Method: "api-token", Name: "Personal Access Token", Sanitized: []string{"host"},
			Credentials: credschema.Object{Fields: []credschema.Field{
				{Name: "apiToken", Trim: true, Min: 1, MinMsg: "API Token required"},
				{Name: "host", Trim: true, Optional: true},
			}},
		}},
		Validate: validate, Routes: registerLookups,
	})
}

func endpoint(credentials models.Credentials) (string, error) {
	host, _ := credentials["host"].(string)
	host = strings.TrimSpace(host)
	raw := host
	if raw == "" {
		raw = "circleci.com"
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" {
		return "", errutil.BadRequest("Invalid CircleCI host: %s", host)
	}
	hostname := u.Hostname()
	if strings.Contains(hostname, ":") {
		hostname = "[" + hostname + "]"
	}
	return "https://" + hostname + "/api", nil
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	base, err := endpoint(in.Credentials)
	if err != nil {
		return nil, errutil.BadRequest("Unable to validate connection: verify credentials")
	}
	token, _ := in.Credentials["apiToken"].(string)
	_, err = registry.REST(ctx, deps, http.MethodGet, base+"/v2/me", http.Header{"Circle-Token": {token}}, nil, nil)
	if err != nil {
		if errors.Is(err, egress.ErrBlocked) {
			return nil, errutil.BadRequest("Unable to validate connection: verify credentials")
		}
		return nil, registry.RESTError(err, "Failed to validate credentials", "Unable to validate connection: verify credentials")
	}
	return in.Credentials, nil
}

type project struct {
	Name string `json:"name"`
	ID   string `json:"id"`
}

type organization struct {
	Name     string    `json:"name"`
	Projects []project `json:"projects"`
}

type organizationsResponse struct {
	Organizations []organization `json:"organizations"`
}

func listOrganizations(ctx context.Context, deps *registry.Deps, credentials models.Credentials) (*organizationsResponse, error) {
	base, err := endpoint(credentials)
	if err != nil {
		return nil, err
	}
	token, _ := credentials["apiToken"].(string)
	headers := http.Header{"Circle-Token": {token}, "Accept-Encoding": {"application/json"}}
	var collaborations []struct{ Name string }
	var projects []struct {
		RepoName string `json:"reponame"`
		UserName string `json:"username"`
		VCSURL   string `json:"vcs_url"`
	}
	if _, err = registry.REST(ctx, deps, http.MethodGet, base+"/v2/me/collaborations", headers, nil, &collaborations); err != nil {
		return nil, registry.RESTError(err, "Failed to fetch CircleCI organizations", "Failed to fetch CircleCI organizations")
	}
	if _, err = registry.REST(ctx, deps, http.MethodGet, base+"/v1.1/projects", headers, nil, &projects); err != nil {
		return nil, registry.RESTError(err, "Failed to fetch CircleCI organizations", "Failed to fetch CircleCI organizations")
	}
	byOrg := make(map[string][]project)
	for _, item := range projects {
		id := item.VCSURL[strings.LastIndexByte(item.VCSURL, '/')+1:]
		byOrg[item.UserName] = append(byOrg[item.UserName], project{Name: item.RepoName, ID: id})
	}
	out := &organizationsResponse{Organizations: make([]organization, 0, len(collaborations))}
	for _, org := range collaborations {
		if org.Name != "" {
			out.Organizations = append(out.Organizations, organization{Name: org.Name, Projects: append([]project{}, byOrg[org.Name]...)})
		}
	}
	return out, nil
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, organizationsResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/projects", OperationID: "listCircleCIOrganizations",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*organizationsResponse, error) {
			connection, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			return listOrganizations(ctx, deps.Deps, connection.Credentials)
		},
	})
}
