// Package flyio syncs secrets to a Fly.io app through its GraphQL API, optionally redeploying the
// app's machines so they pick up the new secrets release.
//
// Spec: backend/src/services/secret-sync/flyio.
package flyio

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/registry"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.Flyio,
		Connection:                 "flyio",
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                registry.ParseRaw(models.DestinationFlyio),
		ParseSyncOptions:           func(raw json.RawMessage) error { return provider.CheckOptionalBoolOption(raw, "autoRedeploy") },
		Impl:                       destination{},
	})
}

const (
	graphQLURL            = "https://api.fly.io/graphql"
	machinesURL           = "https://api.machines.dev/v1"
	machineWaitTimeoutSec = 60
)

type client struct {
	http  *http.Client
	token string
	appID string
}

func open(s *provider.Sync, deps *provider.Deps) (*client, error) {
	var cfg struct {
		AppID string `json:"appId"`
	}
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid Fly.io sync destination config", Err: err}
	}
	var creds struct {
		AccessToken string `json:"accessToken"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	return &client{http: deps.HTTPClient, token: creds.AccessToken, appID: cfg.AppID}, nil
}

func (c *client) header() http.Header {
	return http.Header{"Authorization": {"Bearer " + c.token}, "Content-Type": {"application/json"}, "Accept": {"application/json"}}
}

type graphQLError struct {
	Message string `json:"message"`
}

func (c *client) query(ctx context.Context, query string, variables map[string]any, out any) ([]graphQLError, error) {
	var res struct {
		Data   json.RawMessage `json:"data"`
		Errors []graphQLError  `json:"errors"`
	}
	body := map[string]any{"query": query, "variables": variables}
	if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPost, URL: graphQLURL, Header: c.header(), Body: body}, &res); err != nil {
		return nil, err
	}
	if len(res.Data) > 0 && out != nil {
		if err := json.Unmarshal(res.Data, out); err != nil {
			return nil, err
		}
	}
	return res.Errors, nil
}

func (c *client) secretNames(ctx context.Context) ([]string, error) {
	var data struct {
		App struct {
			Secrets []struct {
				Name string `json:"name"`
			} `json:"secrets"`
		} `json:"app"`
	}
	if _, err := c.query(ctx, "query GetAppSecrets($appId: String!) { app(id: $appId) { id name secrets { name createdAt } } }", map[string]any{"appId": c.appID}, &data); err != nil {
		return nil, err
	}
	names := make([]string, 0, len(data.App.Secrets))
	for _, s := range data.App.Secrets {
		names = append(names, s.Name)
	}
	return names, nil
}

type release struct {
	Release *struct {
		Version int `json:"version"`
	} `json:"release"`
}

func (r *release) version() *int {
	if r == nil || r.Release == nil {
		return nil
	}
	return &r.Release.Version
}

func failed(op string, errs []graphQLError) error {
	messages := make([]string, len(errs))
	for i, e := range errs {
		messages[i] = e.Message
	}
	return &provider.Error{Message: fmt.Sprintf("Fly.io %s failed: %s", op, strings.Join(messages, "; "))}
}

func (c *client) set(ctx context.Context, secrets provider.SecretMap) (*int, error) {
	input := []map[string]any{}
	for _, key := range provider.SortedKeys(secrets) {
		input = append(input, map[string]any{"key": key, "value": secrets[key].Value})
	}
	var data struct {
		SetSecrets *release `json:"setSecrets"`
	}
	errs, err := c.query(ctx, `
        mutation SetAppSecrets($appId: ID!, $secrets: [SecretInput!]!) {
          setSecrets(input: { appId: $appId, secrets: $secrets }) {
            release { version }
          }
        }
      `, map[string]any{"appId": c.appID, "secrets": input}, &data)
	if err != nil {
		return nil, &provider.Error{Err: err}
	}
	if len(errs) > 0 {
		return nil, failed("setSecrets", errs)
	}
	return data.SetSecrets.version(), nil
}

func (c *client) unset(ctx context.Context, keys []string) (*int, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	var data struct {
		UnsetSecrets *release `json:"unsetSecrets"`
	}
	errs, err := c.query(ctx, `
        mutation UnsetAppSecrets($appId: ID!, $keys: [String!]!) {
          unsetSecrets(input: { appId: $appId, keys: $keys }) {
            release { version }
          }
        }
      `, map[string]any{"appId": c.appID, "keys": keys}, &data)
	if err != nil {
		return nil, &provider.Error{Err: err}
	}
	if len(errs) > 0 {
		return nil, failed("unsetSecrets", errs)
	}
	return data.UnsetSecrets.version(), nil
}

// redeploy updates every live machine with its own config so it restarts on the new secrets
// release, waiting for each to start before moving on.
func (c *client) redeploy(ctx context.Context, releaseVersion *int) error {
	var app struct {
		App struct {
			Name string `json:"name"`
		} `json:"app"`
	}
	if _, err := c.query(ctx, "query GetAppName($appId: String!) { app(id: $appId) { name } }", map[string]any{"appId": c.appID}, &app); err != nil {
		return err
	}
	base := machinesURL + "/apps/" + url.PathEscape(app.App.Name) + "/machines"
	var raw any
	if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: base, Header: c.header()}, &raw); err != nil {
		return err
	}
	list, _ := raw.([]any)
	for _, item := range list {
		m, _ := item.(map[string]any)
		state, _ := m["state"].(string)
		if state == "destroyed" || state == "destroying" {
			continue
		}
		region, _ := m["region"].(string)
		cfg, hasConfig := m["config"].(map[string]any)
		if region == "" || !hasConfig {
			continue
		}
		id, _ := m["id"].(string)
		body := map[string]any{"config": cfg, "region": region, "skip_launch": false}
		if releaseVersion != nil {
			body["min_secrets_version"] = *releaseVersion
		}
		if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPost, URL: base + "/" + id, Header: c.header(), Body: body}, nil); err != nil {
			return err
		}
		wait := fmt.Sprintf("%s/%s/wait?state=started&timeout=%d", base, id, machineWaitTimeoutSec)
		if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: wait, Header: c.header()}, nil); err != nil {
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
	version, err := c.set(ctx, secrets)
	if err != nil {
		return err
	}
	if !s.Options.DisableSecretDeletion {
		names, err := c.secretNames(ctx)
		if err != nil {
			return err
		}
		var stale []string
		for _, name := range names {
			if _, keep := secrets[name]; !keep && provider.MatchesSchema(name, s.Environment, s.Options.KeySchema) {
				stale = append(stale, name)
			}
		}
		if _, err := c.unset(ctx, stale); err != nil {
			return err
		}
	}
	if s.Options.AutoRedeploy {
		return c.redeploy(ctx, version)
	}
	return nil
}

func (destination) Get(context.Context, *provider.Deps, *provider.Sync) (provider.SecretMap, error) {
	return nil, provider.NoImport(provider.Flyio)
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
	names, err := c.secretNames(ctx)
	if err != nil {
		return err
	}
	var keys []string
	for _, name := range names {
		if _, ok := secrets[name]; ok {
			keys = append(keys, name)
		}
	}
	version, err := c.unset(ctx, keys)
	if err != nil {
		return err
	}
	if s.Options.AutoRedeploy {
		return c.redeploy(ctx, version)
	}
	return nil
}
