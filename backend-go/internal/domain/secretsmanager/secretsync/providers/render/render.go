// Package render syncs secrets to the environment variables of a Render service or environment group.
//
// Spec: backend/src/services/secret-sync/render.
package render

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.Render,
		Connection:                 "render",
		CanImportSecrets:           true,
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		ParseSyncOptions:           parseSyncOptions,
		Impl:                       destination{},
	})
}

const apiURL = "https://api.render.com/v1"

const (
	scopeService  = "service"
	scopeEnvGroup = "environment-group"
)

type config struct {
	Scope              string `json:"scope"`
	ServiceID          string `json:"serviceId,omitempty"`
	EnvironmentGroupID string `json:"environmentGroupId,omitempty"`
	Type               string `json:"type"`
}

func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	r := provider.NewConfigReader(raw)
	scope, ok := r.Discriminator("scope", []string{scopeService, scopeEnvGroup})
	if !ok {
		return nil, r.Err()
	}
	c := config{Scope: scope}
	if scope == scopeService {
		c.ServiceID = r.String("serviceId", "Service ID is required")
	} else {
		c.EnvironmentGroupID = r.String("environmentGroupId", "Environment Group ID is required")
	}
	c.Type = r.Enum("type", []string{"env", "file"}, "")
	return r.Result(c)
}

func parseSyncOptions(raw json.RawMessage) error {
	r := provider.NewOptionsReader(raw)
	r.Bool("autoRedeployServices", false)
	return r.Err()
}

type envVar struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type client struct {
	http   *http.Client
	header http.Header
	config config
}

const maxRetries = 5

var retryWait = time.Minute

func open(deps *provider.Deps, s *provider.Sync) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid Render sync destination config", Err: err}
	}
	var creds struct {
		APIKey string `json:"apiKey"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	return &client{http: deps.HTTPClient, config: cfg, header: http.Header{
		"Authorization": {"Bearer " + creds.APIKey},
		"Accept":        {"application/json"},
	}}, nil
}

// send retries Render's 429s up to five times, a minute apart.
func (c *client) send(ctx context.Context, r provider.Request, out any) error {
	r.Header = c.header
	for attempt := 0; ; attempt++ {
		_, err := provider.Do(ctx, c.http, r, out)
		if provider.StatusOf(err) != http.StatusTooManyRequests || attempt >= maxRetries {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(retryWait):
		}
	}
}

func (c *client) serviceURL(id string) string { return apiURL + "/services/" + url.PathEscape(id) }

func (c *client) groupURL() string {
	return apiURL + "/env-groups/" + url.PathEscape(c.config.EnvironmentGroupID)
}

func (c *client) list(ctx context.Context) ([]envVar, error) {
	if c.config.Scope == scopeEnvGroup {
		var group struct {
			EnvVars []envVar `json:"envVars"`
		}
		if err := c.send(ctx, provider.Request{Method: http.MethodGet, URL: c.groupURL()}, &group); err != nil {
			return nil, err
		}
		return group.EnvVars, nil
	}
	var all []envVar
	cursor := ""
	for {
		endpoint := c.serviceURL(c.config.ServiceID) + "/env-vars"
		if cursor != "" {
			endpoint += "?" + url.Values{"cursor": {cursor}}.Encode()
		}
		var page []struct {
			EnvVar envVar `json:"envVar"`
			Cursor string `json:"cursor"`
		}
		if err := c.send(ctx, provider.Request{Method: http.MethodGet, URL: endpoint}, &page); err != nil {
			return nil, err
		}
		for _, item := range page {
			all = append(all, item.EnvVar)
		}
		if len(page) == 0 || page[len(page)-1].Cursor == "" {
			return all, nil
		}
		cursor = page[len(page)-1].Cursor
	}
}

// put replaces a service's whole variable list in one call; a group takes its variables one by one and
// keeps the ones not sent.
func (c *client) put(ctx context.Context, vars []envVar) error {
	if c.config.Scope == scopeService {
		if vars == nil {
			vars = []envVar{}
		}
		return c.send(ctx, provider.Request{Method: http.MethodPut, URL: c.serviceURL(c.config.ServiceID) + "/env-vars", Body: vars}, nil)
	}
	for _, v := range vars {
		err := c.send(ctx, provider.Request{Method: http.MethodPut, URL: c.groupURL() + "/env-vars/" + url.PathEscape(v.Key), Body: map[string]string{"value": v.Value}}, nil)
		if err != nil {
			return err
		}
	}
	return nil
}

func (c *client) remove(ctx context.Context, key string) error {
	base := c.groupURL()
	if c.config.Scope == scopeService {
		base = c.serviceURL(c.config.ServiceID)
	}
	return c.send(ctx, provider.Request{Method: http.MethodDelete, URL: base + "/env-vars/" + url.PathEscape(key)}, nil)
}

func (c *client) redeploy(ctx context.Context) error {
	services := []string{c.config.ServiceID}
	if c.config.Scope == scopeEnvGroup {
		var group struct {
			ServiceLinks []struct {
				ID string `json:"id"`
			} `json:"serviceLinks"`
		}
		if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: c.groupURL(), Header: c.header}, &group); err != nil {
			return err
		}
		services = services[:0]
		for _, link := range group.ServiceLinks {
			services = append(services, link.ID)
		}
	}
	for _, id := range services {
		if err := c.send(ctx, provider.Request{Method: http.MethodPost, URL: c.serviceURL(id) + "/deploys", Body: map[string]any{}}, nil); err != nil {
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
	c, err := open(deps, s)
	if err != nil {
		return err
	}
	current, err := c.list(ctx)
	if err != nil {
		return err
	}
	var final []envVar
	var stale []string
	for _, v := range current {
		if _, synced := secrets[v.Key]; synced {
			continue
		}
		if provider.MatchesSchema(v.Key, s.Environment, s.Options.KeySchema) && !s.Options.DisableSecretDeletion {
			stale = append(stale, v.Key)
			continue
		}
		final = append(final, v)
	}
	for _, key := range provider.SortedKeys(secrets) {
		// Render refuses empty variables.
		if secrets[key].Value == "" {
			continue
		}
		final = append(final, envVar{Key: key, Value: secrets[key].Value})
	}
	if err := c.put(ctx, final); err != nil {
		return err
	}
	if c.config.Scope == scopeEnvGroup {
		for _, key := range stale {
			if err := c.remove(ctx, key); err != nil {
				return err
			}
		}
	}
	if s.Options.AutoRedeployServices {
		return c.redeploy(ctx)
	}
	return nil
}

func (destination) Get(ctx context.Context, deps *provider.Deps, s *provider.Sync) (provider.SecretMap, error) {
	c, err := open(deps, s)
	if err != nil {
		return nil, err
	}
	current, err := c.list(ctx)
	if err != nil {
		return nil, err
	}
	out := make(provider.SecretMap, len(current))
	for _, v := range current {
		out[v.Key] = provider.SecretEntry{Value: v.Value}
	}
	return out, nil
}

func (destination) Remove(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, err := open(deps, s)
	if err != nil {
		return err
	}
	current, err := c.list(ctx)
	if err != nil {
		return err
	}
	for _, v := range current {
		if _, synced := secrets[v.Key]; !synced {
			continue
		}
		if err := c.remove(ctx, v.Key); err != nil {
			return err
		}
	}
	if s.Options.AutoRedeployServices {
		return c.redeploy(ctx)
	}
	return nil
}
