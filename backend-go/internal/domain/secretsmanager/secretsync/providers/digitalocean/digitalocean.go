// Package digitalocean syncs secrets to the app-level environment variables of a DigitalOcean App
// Platform app by rewriting the app spec's envs.
//
// Spec: backend/src/services/secret-sync/digital-ocean-app-platform.
package digitalocean

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/registry"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.DigitalOceanAppPlatform,
		Connection:                 "digital-ocean",
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                registry.ParseRaw(models.DestinationDigitalOceanAppPlatform),
		Impl:                       destination{},
	})
}

const apiURL = "https://api.digitalocean.com/v2"

var envKeyPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

const envKeyRule = "DigitalOcean environment variable names must start with a letter or underscore and contain only letters, digits and underscores (no hyphens)."

// app keeps the spec as decoded JSON because the whole spec is sent back on update.
type app struct {
	Spec                 map[string]any `json:"spec"`
	InProgressDeployment any            `json:"in_progress_deployment"`
	PendingDeployment    any            `json:"pending_deployment"`
}

func (a *app) envs() []map[string]any {
	raw, _ := a.Spec["envs"].([]any)
	out := make([]map[string]any, 0, len(raw))
	for _, e := range raw {
		if m, ok := e.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func (a *app) assertNoDeploymentInProgress() error {
	if a.InProgressDeployment != nil || a.PendingDeployment != nil {
		return &provider.Error{Message: fmt.Sprintf("A deployment is in progress for DigitalOcean app '%v'. Wait for the deployment to finish, then sync again.", a.Spec["name"])}
	}
	return nil
}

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
		return nil, &provider.Error{Permanent: true, Message: "Invalid DigitalOcean App Platform sync destination config", Err: err}
	}
	var creds struct {
		APIToken string `json:"apiToken"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	return &client{http: deps.HTTPClient, token: creds.APIToken, appID: cfg.AppID}, nil
}

func (c *client) header() http.Header {
	return http.Header{"Authorization": {"Bearer " + c.token}, "Content-Type": {"application/json"}, "Accept": {"application/json"}}
}

func (c *client) get(ctx context.Context) (*app, error) {
	var res struct {
		App app `json:"app"`
	}
	if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: apiURL + "/apps/" + c.appID, Header: c.header()}, &res); err != nil {
		return nil, err
	}
	if res.App.Spec == nil {
		res.App.Spec = map[string]any{}
	}
	return &res.App, nil
}

// putEnvs re-reads the app and writes its spec back with envs replaced, as the TS client does.
func (c *client) putEnvs(ctx context.Context, envs []map[string]any) error {
	current, err := c.get(ctx)
	if err != nil {
		return err
	}
	spec := make(map[string]any, len(current.Spec)+1)
	for k, v := range current.Spec {
		spec[k] = v
	}
	spec["envs"] = envs
	_, err = provider.Do(ctx, c.http, provider.Request{Method: http.MethodPut, URL: apiURL + "/apps/" + c.appID, Header: c.header(), Body: map[string]any{"spec": spec}}, nil)
	return err
}

type destination struct{}

func (destination) Sync(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	var invalid []string
	for _, key := range provider.SortedKeys(secrets) {
		if !envKeyPattern.MatchString(key) {
			invalid = append(invalid, key)
		}
	}
	if len(invalid) > 0 {
		noun := "keys are"
		if len(invalid) == 1 {
			noun = "key is"
		}
		return &provider.Error{SecretKey: invalid[0], Permanent: true,
			Message: fmt.Sprintf("%d secret %s not a valid DigitalOcean environment variable name: %s. %s", len(invalid), noun, strings.Join(invalid, ", "), envKeyRule)}
	}
	c, err := open(s, deps)
	if err != nil {
		return err
	}
	current, err := c.get(ctx)
	if err != nil {
		return err
	}
	if err := current.assertNoDeploymentInProgress(); err != nil {
		return err
	}
	var envs []map[string]any
	seen := map[string]bool{}
	for _, e := range current.envs() {
		key, _ := e["key"].(string)
		seen[key] = true
		if secret, ok := secrets[key]; ok {
			envs = append(envs, map[string]any{"key": key, "value": secret.Value, "type": "SECRET"})
			continue
		}
		if !s.Options.DisableSecretDeletion && provider.MatchesSchema(key, s.Environment, s.Options.KeySchema) {
			continue
		}
		envs = append(envs, e)
	}
	for _, key := range provider.SortedKeys(secrets) {
		if !seen[key] {
			envs = append(envs, map[string]any{"key": key, "value": secrets[key].Value, "type": "SECRET"})
		}
	}
	if envs == nil {
		envs = []map[string]any{}
	}
	if err := c.putEnvs(ctx, envs); err != nil {
		return &provider.Error{Err: err}
	}
	return nil
}

func (destination) Get(context.Context, *provider.Deps, *provider.Sync) (provider.SecretMap, error) {
	return nil, provider.NoImport(provider.DigitalOceanAppPlatform)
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
	current, err := c.get(ctx)
	if err != nil {
		return &provider.Error{Err: err}
	}
	if err := current.assertNoDeploymentInProgress(); err != nil {
		return err
	}
	kept := []map[string]any{}
	for _, e := range current.envs() {
		key, _ := e["key"].(string)
		if _, remove := secrets[key]; !remove {
			kept = append(kept, e)
		}
	}
	if err := c.putEnvs(ctx, kept); err != nil {
		return &provider.Error{Err: err}
	}
	return nil
}
