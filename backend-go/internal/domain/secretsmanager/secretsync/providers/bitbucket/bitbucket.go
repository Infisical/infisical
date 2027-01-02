// Package bitbucket syncs secrets to a Bitbucket repository's pipeline variables, or to a
// deployment environment's variables when the sync names one.
//
// Spec: backend/src/services/secret-sync/bitbucket.
package bitbucket

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/registry"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.Bitbucket,
		Connection:                 "bitbucket",
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                registry.ParseRaw(models.DestinationBitbucket),
		Impl:                       destination{},
	})
}

const (
	apiURL   = "https://api.bitbucket.org"
	pageSize = 100
	maxPages = 50
)

type config struct {
	WorkspaceSlug  string `json:"workspaceSlug"`
	RepositorySlug string `json:"repositorySlug"`
	EnvironmentID  string `json:"environmentId"`
}

type variable struct {
	UUID string `json:"uuid"`
	Key  string `json:"key"`
}

type client struct {
	http *http.Client
	auth string
	cfg  config
}

func open(s *provider.Sync, deps *provider.Deps) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid Bitbucket sync destination config", Err: err}
	}
	var creds struct {
		Email    string `json:"email"`
		APIToken string `json:"apiToken"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	auth := "Basic " + base64.StdEncoding.EncodeToString([]byte(creds.Email+":"+creds.APIToken))
	return &client{http: deps.HTTPClient, auth: auth, cfg: cfg}, nil
}

func (c *client) variablesURL(id string) string {
	base := apiURL + "/2.0/repositories/" + url.PathEscape(c.cfg.WorkspaceSlug) + "/" + url.PathEscape(c.cfg.RepositorySlug)
	if c.cfg.EnvironmentID != "" {
		return base + "/deployments_config/environments/" + c.cfg.EnvironmentID + "/variables/" + id
	}
	return base + "/pipelines_config/variables/" + id
}

// list reads every variable. A partial list would make variables past the cap look absent, so
// the sync would try to create them and skip deleting the ones it owns; it fails instead.
func (c *client) list(ctx context.Context) ([]variable, error) {
	kind := "pipeline"
	if c.cfg.EnvironmentID != "" {
		kind = "deployment"
	}
	repository := fmt.Sprintf("'%s/%s'", c.cfg.WorkspaceSlug, c.cfg.RepositorySlug)
	next := fmt.Sprintf("%s?pagelen=%d", c.variablesURL(""), pageSize)
	requested := map[string]bool{}
	var out []variable
	for page := 0; page < maxPages; page++ {
		requested[next] = true
		var res struct {
			Values []variable `json:"values"`
			Next   string     `json:"next"`
		}
		if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: next, Header: http.Header{"Authorization": {c.auth}, "Accept": {"application/json"}}}, &res); err != nil {
			return nil, err
		}
		out = append(out, res.Values...)
		if res.Next == "" || len(res.Values) == 0 {
			return out, nil
		}
		// Every page request carries the API token, and Bitbucket has sent next links on other
		// hosts, so a link leaving the API origin (or looping back) is never followed.
		u, err := url.Parse(res.Next)
		if err != nil || u.Scheme+"://"+u.Host != apiURL || requested[u.String()] {
			return nil, fmt.Errorf("Could not read the Bitbucket %s variables of repository %s: Bitbucket returned an invalid link to the next page. Sync again later, and contact Infisical support if it keeps failing.", kind, repository)
		}
		next = u.String()
	}
	return nil, fmt.Errorf("Could not sync repository %s: it has more than %s Bitbucket %s variables, the most Infisical reads. Remove unused variables and sync again.", repository, "5,000", kind)
}

func (c *client) upsert(ctx context.Context, existing []variable, key, value string) error {
	h := http.Header{"Authorization": {c.auth}, "Content-Type": {"application/json"}}
	body := map[string]any{"key": key, "value": value, "secured": true}
	for _, v := range existing {
		if v.Key == key {
			_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPut, URL: c.variablesURL(v.UUID), Header: h, Body: body}, nil)
			return err
		}
	}
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPost, URL: c.variablesURL(""), Header: h, Body: body}, nil)
	return err
}

func (c *client) deleteKeys(ctx context.Context, keep func(key string) bool) error {
	existing, err := c.list(ctx)
	if err != nil {
		return err
	}
	for _, v := range existing {
		if keep(v.Key) {
			continue
		}
		if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodDelete, URL: c.variablesURL(v.UUID), Header: http.Header{"Authorization": {c.auth}}}, nil); err != nil {
			return err
		}
	}
	return nil
}

type destination struct{}

func (destination) Sync(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, err := open(s, deps)
	if err != nil {
		return err
	}
	existing, err := c.list(ctx)
	if err != nil {
		return &provider.Error{Err: err}
	}
	for _, key := range provider.SortedKeys(secrets) {
		if err := c.upsert(ctx, existing, key, secrets[key].Value); err != nil {
			return &provider.Error{Err: err}
		}
	}
	if s.Options.DisableSecretDeletion {
		return nil
	}
	err = c.deleteKeys(ctx, func(key string) bool {
		_, inPayload := secrets[key]
		return inPayload || !provider.MatchesSchema(key, s.Environment, s.Options.KeySchema)
	})
	if err != nil {
		return &provider.Error{Err: err}
	}
	return nil
}

func (destination) Get(context.Context, *provider.Deps, *provider.Sync) (provider.SecretMap, error) {
	return nil, provider.NoImport(provider.Bitbucket)
}

func (destination) Remove(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, err := open(s, deps)
	if err != nil {
		return err
	}
	if err := c.deleteKeys(ctx, func(key string) bool { _, ok := secrets[key]; return !ok }); err != nil {
		return &provider.Error{Err: err}
	}
	return nil
}
