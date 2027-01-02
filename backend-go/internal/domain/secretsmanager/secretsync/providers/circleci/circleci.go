// Package circleci syncs secrets to a CircleCI project's environment variables.
//
// Spec: backend/src/services/secret-sync/circleci.
package circleci

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.CircleCI,
		Connection:                 "circleci",
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                registry.ParseRaw(models.DestinationCircleCI),
		Impl:                       destination{},
	})
}

type config struct {
	OrgName     string `json:"orgName"`
	ProjectName string `json:"projectName"`
	ProjectID   string `json:"projectId"`
}

type client struct {
	http  *http.Client
	base  string
	token string
	slug  string
}

// apiURL mirrors the CircleCI app connection: an optional host, defaulting to circleci.com,
// always reached over https.
func apiURL(host string) (string, error) {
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

func open(ctx context.Context, s *provider.Sync, deps *provider.Deps) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid CircleCI sync destination config", Err: err}
	}
	var creds struct {
		APIToken string `json:"apiToken"`
		Host     string `json:"host"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	base, err := apiURL(creds.Host)
	if err != nil {
		return nil, err
	}
	c := &client{http: deps.HTTPClient, base: base, token: creds.APIToken}
	if c.slug, err = c.projectSlug(ctx, cfg); err != nil {
		return nil, err
	}
	return c, nil
}

func (c *client) readHeader() http.Header {
	return http.Header{"Circle-Token": {c.token}, "Accept-Encoding": {"application/json"}}
}

func (c *client) writeHeader() http.Header {
	return http.Header{"Circle-Token": {c.token}, "Content-Type": {"application/json"}}
}

// projectSlug looks the project up by ID, and when CircleCI does not know the ID falls back to
// "<org slug>/<project name>", preferring the org named in the config.
func (c *client) projectSlug(ctx context.Context, cfg config) (string, error) {
	var project struct {
		Slug string `json:"slug"`
	}
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: c.base + "/v2/project/" + cfg.ProjectID, Header: c.readHeader()}, &project)
	if err == nil {
		return project.Slug, nil
	}
	var apiErr *provider.APIError
	if errors.As(err, &apiErr) {
		body, _ := apiErr.Body.(map[string]any)
		if body["message"] != "Not Found" {
			return "", errutil.BadRequest("Failed to get CircleCI project by project ID")
		}
	}
	var orgs []struct {
		Slug string `json:"slug"`
		Name string `json:"name"`
	}
	if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: c.base + "/v2/me/collaborations", Header: c.readHeader()}, &orgs); err != nil || len(orgs) == 0 {
		return "", errutil.BadRequest("Failed to get CircleCI project by organization name")
	}
	for _, o := range orgs {
		if cfg.OrgName != "" && o.Name == cfg.OrgName {
			return o.Slug + "/" + cfg.ProjectName, nil
		}
	}
	return orgs[0].Slug + "/" + cfg.ProjectName, nil
}

func (c *client) list(ctx context.Context) ([]string, error) {
	var names []string
	token := ""
	for {
		u := c.base + "/v2/project/" + c.slug + "/envvar"
		if token != "" {
			u += "?page-token=" + token
		}
		var res struct {
			Items []struct {
				Name string `json:"name"`
			} `json:"items"`
			NextPageToken string `json:"next_page_token"`
		}
		if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: u, Header: c.readHeader()}, &res); err != nil {
			return nil, err
		}
		for _, it := range res.Items {
			names = append(names, it.Name)
		}
		if res.NextPageToken == "" {
			return names, nil
		}
		token = res.NextPageToken
	}
}

func (c *client) put(ctx context.Context, name, value string) error {
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPost, URL: c.base + "/v2/project/" + c.slug + "/envvar", Header: c.writeHeader(), Body: map[string]any{"name": name, "value": value}}, nil)
	return err
}

func (c *client) delete(ctx context.Context, name string) error {
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodDelete, URL: c.base + "/v2/project/" + c.slug + "/envvar/" + url.PathEscape(name), Header: c.writeHeader()}, nil)
	return err
}

type destination struct{}

func (destination) Sync(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, err := open(ctx, s, deps)
	if err != nil {
		return err
	}
	existing, err := c.list(ctx)
	if err != nil {
		return err
	}
	for _, key := range provider.SortedKeys(secrets) {
		if secrets[key].Value == "" {
			continue
		}
		if err := c.put(ctx, key, secrets[key].Value); err != nil {
			return &provider.Error{SecretKey: key, Err: err}
		}
	}
	if s.Options.DisableSecretDeletion {
		return nil
	}
	for _, name := range existing {
		if _, keep := secrets[name]; keep || !provider.MatchesSchema(name, s.Environment, s.Options.KeySchema) {
			continue
		}
		if err := c.delete(ctx, name); err != nil {
			return &provider.Error{SecretKey: name, Err: err}
		}
	}
	return nil
}

func (destination) Get(context.Context, *provider.Deps, *provider.Sync) (provider.SecretMap, error) {
	return nil, provider.NoImport(provider.CircleCI)
}

func (destination) Remove(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, err := open(ctx, s, deps)
	if err != nil {
		return err
	}
	existing, err := c.list(ctx)
	if err != nil {
		return err
	}
	present := map[string]bool{}
	for _, name := range existing {
		present[name] = true
	}
	for _, key := range provider.SortedKeys(secrets) {
		if !present[key] {
			continue
		}
		if err := c.delete(ctx, key); err != nil {
			return &provider.Error{SecretKey: key, Err: err}
		}
	}
	return nil
}
