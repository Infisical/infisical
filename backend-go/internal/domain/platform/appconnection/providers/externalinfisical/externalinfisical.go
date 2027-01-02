package externalinfisical

import (
	"bytes"
	"context"
	"encoding/json"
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

const provider = models.ProviderExternalInfisical

var clientIDPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func init() {
	registry.Register(registry.Definition{
		App: provider, Methods: []registry.Method{{
			Method: "machine-identity-universal-auth", Name: "Machine Identity - Universal Auth", Sanitized: []string{"instanceUrl", "machineIdentityClientId"},
			Credentials: credschema.Object{Fields: []credschema.Field{
				{Name: "instanceUrl", Trim: true, URL: true, URLMsg: "Instance URL must be a valid URL", Min: 1, MinMsg: "Instance URL is required", Max: 512, MaxMsg: "Instance URL cannot exceed 512 characters"},
				{Name: "machineIdentityClientId", Trim: true, Min: 1, MinMsg: "Machine Identity Client ID is required", Pattern: clientIDPattern, PatternMsg: "Machine Identity Client ID must be a valid UUID"},
				{Name: "machineIdentityClientSecret", Trim: true, Min: 1, MinMsg: "Machine Identity Client Secret is required", Max: 512, MaxMsg: "Machine Identity Client Secret cannot exceed 512 characters"},
			}},
		}},
		Validate: validate, Routes: registerLookups,
	})
}

type client struct {
	baseURL      string
	clientID     string
	clientSecret string
}

func newClient(credentials models.Credentials) client {
	base, _ := credentials["instanceUrl"].(string)
	id, _ := credentials["machineIdentityClientId"].(string)
	secret, _ := credentials["machineIdentityClientSecret"].(string)
	return client{baseURL: strings.TrimRight(base, "/"), clientID: id, clientSecret: secret}
}

func (c client) authHeaders(ctx context.Context, deps *registry.Deps) (http.Header, error) {
	body, err := json.Marshal(map[string]string{"clientId": c.clientID, "clientSecret": c.clientSecret})
	if err != nil {
		return nil, err
	}
	var login struct {
		AccessToken string `json:"accessToken"`
	}
	headers := http.Header{"Content-Type": {"application/json"}, "Accept": {"application/json"}}
	_, err = registry.REST(ctx, deps, http.MethodPost, c.baseURL+"/api/v1/auth/universal-auth/login", headers, bytes.NewReader(body), &login)
	if err != nil {
		return nil, err
	}
	if login.AccessToken == "" {
		return nil, errutil.BadRequest("Unable to validate connection: verify credentials")
	}
	return http.Header{"Authorization": {"Bearer " + login.AccessToken}, "Accept": {"application/json"}}, nil
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	c := newClient(in.Credentials)
	exists, err := deps.LocalUniversalAuthClientIDExists(ctx, c.clientID)
	if err != nil {
		return nil, err
	}
	if exists {
		return nil, errutil.BadRequest("Cannot create an Infisical connection targeting the same instance. Use a machine identity from a different Infisical instance.")
	}
	if _, err = c.authHeaders(ctx, deps); err != nil {
		return nil, registry.RESTError(err, "Failed to validate credentials", "Unable to validate connection: verify credentials")
	}
	return in.Credentials, nil
}

type resource struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}
type project struct {
	resource
	Environments []resource `json:"environments"`
}
type projectsResponse struct {
	Projects []project `json:"projects"`
}
type folder struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Path string `json:"path"`
}
type environment struct {
	resource
	Folders []folder `json:"folders"`
}
type folderTree map[string]environment
type treeRequest struct {
	ConnectionID string `path:"connectionId"`
	ProjectID    string `path:"projectId"`
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	modes := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	route.Register(r, route.Route[registry.LookupRequest, projectsResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/projects", OperationID: "listExternalInfisicalProjects", Auth: modes, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*projectsResponse, error) {
			connection, err := req.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			c := newClient(connection.Credentials)
			h, err := c.authHeaders(ctx, deps.Deps)
			if err != nil {
				return nil, err
			}
			var out projectsResponse
			_, err = registry.REST(ctx, deps.Deps, http.MethodGet, c.baseURL+"/api/v1/projects?type=secret-manager", h, nil, &out)
			if err != nil {
				return nil, registry.RESTError(err, "Failed to list projects from remote Infisical", "Unable to list projects from remote Infisical")
			}
			if out.Projects == nil {
				out.Projects = []project{}
			}
			for i := range out.Projects {
				if out.Projects[i].Environments == nil {
					out.Projects[i].Environments = []resource{}
				}
			}
			return &out, nil
		},
	})
	route.Register(r, route.Route[treeRequest, folderTree]{
		Method: http.MethodGet, Path: "/{connectionId}/projects/{projectId}/environment-folder-tree", OperationID: "getExternalInfisicalEnvironmentFolderTree", Auth: modes, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *treeRequest) (*folderTree, error) {
			lookup := registry.LookupRequest{ConnectionID: req.ConnectionID}
			connection, err := lookup.Connect(ctx, deps, provider)
			if err != nil {
				return nil, err
			}
			c := newClient(connection.Credentials)
			h, err := c.authHeaders(ctx, deps.Deps)
			if err != nil {
				return nil, err
			}
			var out folderTree
			_, err = registry.REST(ctx, deps.Deps, http.MethodGet, c.baseURL+"/api/v1/projects/"+url.PathEscape(req.ProjectID)+"/environment-folder-tree", h, nil, &out)
			if err != nil {
				return nil, registry.RESTError(err, "Failed to get folder tree from remote Infisical", "Unable to get folder tree from remote Infisical")
			}
			if out == nil {
				out = folderTree{}
			}
			return &out, nil
		},
	})
}
