// Package heroku syncs secrets to the config vars of a Heroku app with one batched PATCH per run.
//
// Spec: backend/src/services/secret-sync/heroku.
package heroku

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.Heroku,
		Connection:                 "heroku",
		CanImportSecrets:           true,
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		Impl:                       destination{},
	})
}

const apiURL = "https://api.heroku.com"

type config struct {
	App     string `json:"app"`
	AppName string `json:"appName"`
}

func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	r := provider.NewConfigReader(raw)
	c := config{App: strings.TrimSpace(r.String("app", "")), AppName: strings.TrimSpace(r.String("appName", ""))}
	if err := r.Err(); err != nil {
		return nil, err
	}
	if c.App == "" {
		r.Custom("App required", "app")
	}
	if c.AppName == "" {
		r.Custom("App name required", "appName")
	}
	return r.Result(c)
}

type credentials struct {
	AuthToken    string `json:"authToken"`
	RefreshToken string `json:"refreshToken"`
	ExpiresAt    string `json:"expiresAt"`
}

type client struct {
	http   *http.Client
	url    string
	header http.Header
}

func open(ctx context.Context, deps *provider.Deps, s *provider.Sync) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid Heroku sync destination config", Err: err}
	}
	var creds credentials
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	token := creds.AuthToken
	if s.Connection.Method == "oauth" && creds.RefreshToken != "" {
		if expires, err := time.Parse(time.RFC3339Nano, creds.ExpiresAt); err == nil && expires.Before(time.Now()) {
			if token, err = deps.RefreshOAuthToken(ctx, s.Connection); err != nil {
				return nil, err
			}
		}
	}
	return &client{
		http: deps.HTTPClient,
		url:  apiURL + "/apps/" + url.PathEscape(cfg.App) + "/config-vars",
		header: http.Header{
			"Authorization": {"Bearer " + token},
			"Accept":        {"application/vnd.heroku+json; version=3"},
		},
	}, nil
}

func (c *client) configVars(ctx context.Context) (map[string]*string, error) {
	vars := map[string]*string{}
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: c.url, Header: c.header}, &vars)
	return vars, err
}

// update sets each var; a nil value deletes it.
func (c *client) update(ctx context.Context, vars map[string]*string) error {
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPatch, URL: c.url, Header: c.header, Body: vars}, nil)
	return err
}

type destination struct{}

func (destination) Sync(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, err := open(ctx, deps, s)
	if err != nil {
		return err
	}
	updated := make(map[string]*string, len(secrets))
	for key, entry := range secrets {
		updated[key] = &entry.Value
	}
	if !s.Options.DisableSecretDeletion {
		current, err := c.configVars(ctx)
		if err != nil {
			return &provider.Error{SecretKey: "batch_update", Err: err}
		}
		for key := range current {
			if _, keep := secrets[key]; !keep && provider.MatchesSchema(key, s.Environment, s.Options.KeySchema) {
				updated[key] = nil
			}
		}
	}
	if err := c.update(ctx, updated); err != nil {
		return &provider.Error{SecretKey: "batch_update", Err: err}
	}
	return nil
}

func (destination) Get(ctx context.Context, deps *provider.Deps, s *provider.Sync) (provider.SecretMap, error) {
	c, err := open(ctx, deps, s)
	if err != nil {
		return nil, err
	}
	current, err := c.configVars(ctx)
	if err != nil {
		return nil, err
	}
	out := make(provider.SecretMap, len(current))
	for key, value := range current {
		if value != nil && *value != "" {
			out[key] = provider.SecretEntry{Value: *value}
		}
	}
	return out, nil
}

func (destination) Remove(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, err := open(ctx, deps, s)
	if err != nil {
		return err
	}
	current, err := c.configVars(ctx)
	if err != nil {
		return &provider.Error{SecretKey: "batch_remove", Err: err}
	}
	removed := map[string]*string{}
	for key := range secrets {
		if _, ok := current[key]; ok {
			removed[key] = nil
		}
	}
	if len(removed) == 0 {
		return nil
	}
	if err := c.update(ctx, removed); err != nil {
		return &provider.Error{SecretKey: "batch_remove", Err: err}
	}
	return nil
}
