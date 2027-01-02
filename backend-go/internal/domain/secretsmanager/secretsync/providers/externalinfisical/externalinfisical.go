// Package externalinfisical syncs secrets into a folder of a project on another Infisical
// instance, authenticating with a machine identity's universal auth.
//
// Spec: backend/src/services/secret-sync/external-infisical.
package externalinfisical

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
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.ExternalInfisical,
		Connection:                 "external-infisical",
		CanImportSecrets:           true,
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                registry.ParseRaw(models.DestinationExternalInfisical),
		Impl:                       destination{},
	})
}

type config struct {
	ProjectID   string `json:"projectId"`
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
}

type remoteSecret struct {
	SecretKey   string `json:"secretKey"`
	SecretValue string `json:"secretValue"`
}

type client struct {
	http  *http.Client
	base  string
	token string
	cfg   config
}

func open(ctx context.Context, s *provider.Sync, deps *provider.Deps) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid External Infisical sync destination config", Err: err}
	}
	var creds struct {
		InstanceURL  string `json:"instanceUrl"`
		ClientID     string `json:"machineIdentityClientId"`
		ClientSecret string `json:"machineIdentityClientSecret"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	c := &client{http: deps.HTTPClient, base: strings.TrimSuffix(creds.InstanceURL, "/"), cfg: cfg}
	var login struct {
		AccessToken string `json:"accessToken"`
	}
	req := provider.Request{Method: http.MethodPost, URL: strings.TrimRight(creds.InstanceURL, "/") + "/api/v1/auth/universal-auth/login",
		Header: http.Header{"Content-Type": {"application/json"}}, Body: map[string]string{"clientId": creds.ClientID, "clientSecret": creds.ClientSecret}}
	if _, err := provider.Do(ctx, c.http, req, &login); err != nil {
		return nil, err
	}
	c.token = login.AccessToken
	return c, nil
}

func (c *client) header() http.Header {
	return http.Header{"Authorization": {"Bearer " + c.token}, "Content-Type": {"application/json"}}
}

func (c *client) list(ctx context.Context) ([]remoteSecret, error) {
	q := url.Values{"workspaceId": {c.cfg.ProjectID}, "environment": {c.cfg.Environment}, "secretPath": {c.cfg.SecretPath}}
	var res struct {
		Secrets []remoteSecret `json:"secrets"`
	}
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: c.base + "/api/v3/secrets/raw?" + q.Encode(), Header: c.header()}, &res)
	return res.Secrets, err
}

func (c *client) batch(ctx context.Context, method string, secrets []map[string]string) error {
	if len(secrets) == 0 {
		return nil
	}
	body := map[string]any{"workspaceId": c.cfg.ProjectID, "environment": c.cfg.Environment, "secretPath": c.cfg.SecretPath, "secrets": secrets}
	_, err := provider.Do(ctx, c.http, provider.Request{Method: method, URL: c.base + "/api/v3/secrets/batch/raw", Header: c.header(), Body: body}, nil)
	return err
}

// syncError retries server errors, 429 and network failures, and shows the remote instance's
// message when it sent one.
func syncError(err error) error {
	var apiErr *provider.APIError
	if !errors.As(err, &apiErr) {
		return err
	}
	out := &provider.Error{Err: err, Permanent: apiErr.Status >= 400 && apiErr.Status < 500 && apiErr.Status != http.StatusTooManyRequests}
	if body, ok := apiErr.Body.(map[string]any); ok {
		if msg, ok := body["message"].(string); ok {
			out.Message = msg
		}
	}
	return out
}

type destination struct{}

func (destination) Sync(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, err := open(ctx, s, deps)
	if err != nil {
		return syncError(err)
	}
	remote, err := c.list(ctx)
	if err != nil {
		return syncError(err)
	}
	remoteValues := make(map[string]string, len(remote))
	for _, r := range remote {
		remoteValues[r.SecretKey] = r.SecretValue
	}
	var create, update, remove []map[string]string
	for _, key := range provider.SortedKeys(secrets) {
		value := secrets[key].Value
		current, exists := remoteValues[key]
		switch {
		case !exists:
			create = append(create, map[string]string{"secretKey": key, "secretValue": value, "type": "shared"})
		case current != value:
			update = append(update, map[string]string{"secretKey": key, "secretValue": value, "type": "shared"})
		}
	}
	if !s.Options.DisableSecretDeletion {
		for _, r := range remote {
			if _, keep := secrets[r.SecretKey]; !keep && provider.MatchesSchema(r.SecretKey, s.Environment, s.Options.KeySchema) {
				remove = append(remove, map[string]string{"secretKey": r.SecretKey})
			}
		}
	}
	for _, step := range []struct {
		method  string
		secrets []map[string]string
	}{{http.MethodPost, create}, {http.MethodPatch, update}, {http.MethodDelete, remove}} {
		if err := c.batch(ctx, step.method, step.secrets); err != nil {
			return syncError(err)
		}
	}
	return nil
}

func (destination) Get(ctx context.Context, deps *provider.Deps, s *provider.Sync) (provider.SecretMap, error) {
	c, err := open(ctx, s, deps)
	if err != nil {
		return nil, syncError(err)
	}
	remote, err := c.list(ctx)
	if err != nil {
		return nil, syncError(err)
	}
	out := make(provider.SecretMap, len(remote))
	for _, r := range remote {
		out[r.SecretKey] = provider.SecretEntry{Value: r.SecretValue}
	}
	return out, nil
}

func (destination) Remove(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, err := open(ctx, s, deps)
	if err != nil {
		return syncError(err)
	}
	var remove []map[string]string
	for _, key := range provider.SortedKeys(secrets) {
		remove = append(remove, map[string]string{"secretKey": key})
	}
	return syncError(c.batch(ctx, http.MethodDelete, remove))
}
