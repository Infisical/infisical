// Package cloudflarepages syncs secrets to the environment variables of one deployment
// environment (production or preview) of a Cloudflare Pages project.
//
// Spec: backend/src/services/secret-sync/cloudflare-pages.
package cloudflarepages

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
		Destination:                provider.CloudflarePages,
		Connection:                 "cloudflare",
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                registry.ParseRaw(models.DestinationCloudflarePages),
		Impl:                       destination{},
	})
}

const apiURL = "https://api.cloudflare.com/client/v4"

type variableType string

const (
	typeSecret variableType = "secret_text"
	typeText   variableType = "plain_text"
)

func (t variableType) label() string {
	if t == typeText {
		return "text"
	}
	return "secret"
}

type config struct {
	ProjectName  string       `json:"projectName"`
	Environment  string       `json:"environment"`
	VariableType variableType `json:"variableType"`
}

type client struct {
	http   *http.Client
	token  string
	url    string
	config config
}

func open(s *provider.Sync, deps *provider.Deps) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid Cloudflare Pages sync destination config", Err: err}
	}
	var creds struct {
		AccountID string `json:"accountId"`
		APIToken  string `json:"apiToken"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	return &client{http: deps.HTTPClient, token: creds.APIToken, config: cfg,
		url: apiURL + "/accounts/" + creds.AccountID + "/pages/projects/" + url.PathEscape(cfg.ProjectName)}, nil
}

func (c *client) header() http.Header {
	return http.Header{"Authorization": {"Bearer " + c.token}, "Content-Type": {"application/json"}, "Accept": {"application/json"}}
}

// variables returns each variable's type in the configured environment.
func (c *client) variables(ctx context.Context) (map[string]variableType, error) {
	var res struct {
		Result struct {
			DeploymentConfigs map[string]struct {
				EnvVars map[string]*struct {
					Type variableType `json:"type"`
				} `json:"env_vars"`
			} `json:"deployment_configs"`
		} `json:"result"`
	}
	if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: c.url, Header: c.header()}, &res); err != nil {
		return nil, err
	}
	env, ok := res.Result.DeploymentConfigs[c.config.Environment]
	if !ok {
		return nil, fmt.Errorf("Cannot read properties of undefined (reading 'env_vars')")
	}
	out := make(map[string]variableType, len(env.EnvVars))
	for key, v := range env.EnvVars {
		if v != nil {
			out[key] = v.Type
		}
	}
	return out, nil
}

// update patches the environment's variables; a nil value deletes that variable.
func (c *client) update(ctx context.Context, vars map[string]any) error {
	body := map[string]any{"deployment_configs": map[string]any{c.config.Environment: map[string]any{"env_vars": vars}}}
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPatch, URL: c.url, Header: c.header(), Body: body}, nil)
	return err
}

func (c *client) syncType() variableType {
	if c.config.VariableType == "" {
		return typeSecret
	}
	return c.config.VariableType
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
	existing, err := c.variables(ctx)
	if err != nil {
		return err
	}
	want := c.syncType()
	var conflicts []string
	skipped := map[string]bool{}
	for _, key := range provider.SortedKeys(secrets) {
		if t, ok := existing[key]; ok && t != want {
			conflicts = append(conflicts, fmt.Sprintf("%s (%s)", key, t.label()))
			skipped[key] = true
		}
	}
	// Infisical never changes a variable's type; an explicit type makes a clash an error, the
	// default only skips the clashing keys.
	if len(conflicts) > 0 && c.config.VariableType != "" {
		return &provider.Error{Permanent: true, Message: "The following secrets already exist in the Cloudflare Pages environment as a different type: " +
			strings.Join(conflicts, ", ") + ". Infisical doesn't change a variable's type, so nothing was synced. Delete them in Cloudflare or change the sync's variable type, then sync again."}
	}
	vars := map[string]any{}
	for key, secret := range secrets {
		if !skipped[key] {
			vars[key] = map[string]any{"type": want, "value": secret.Value}
		}
	}
	if !s.Options.DisableSecretDeletion {
		for key, t := range existing {
			if _, inPayload := secrets[key]; inPayload || t != want || !provider.MatchesSchema(key, s.Environment, s.Options.KeySchema) {
				continue
			}
			vars[key] = nil
		}
	}
	return c.update(ctx, vars)
}

func (destination) Get(context.Context, *provider.Deps, *provider.Sync) (provider.SecretMap, error) {
	return nil, provider.NoImport(provider.CloudflarePages)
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
	existing, err := c.variables(ctx)
	if err != nil {
		return err
	}
	want := c.syncType()
	vars := map[string]any{}
	for key, t := range existing {
		if _, inPayload := secrets[key]; inPayload && t == want && provider.MatchesSchema(key, s.Environment, s.Options.KeySchema) {
			vars[key] = nil
		}
	}
	if len(vars) == 0 {
		return nil
	}
	return c.update(ctx, vars)
}
