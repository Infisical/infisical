// Package hcvault syncs secrets to one path of a HashiCorp Vault KV (v1 or v2) mount. Vault
// versions the whole path on each write, so a run writes every secret in a single request.
//
// Spec: backend/src/services/secret-sync/hc-vault.
package hcvault

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.HCVault,
		Connection:                 "hashicorp-vault",
		CanImportSecrets:           true,
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		Impl:                       destination{},
	})
}

type config struct {
	Mount string `json:"mount"`
	Path  string `json:"path"`
}

var (
	edgeSlashes = regexp.MustCompile(`^/+|/+$`)
	validPath   = regexp.MustCompile(`^([a-zA-Z0-9._-]+/)*[a-zA-Z0-9._-]+$`)
)

const invalidPathMessage = "Invalid Vault path format. Use alphanumerics, dots, dashes, underscores, and single slashes between segments."

func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	r := provider.NewConfigReader(raw)
	c := config{
		Mount: strings.TrimSpace(r.String("mount", "")),
		Path:  strings.TrimSpace(r.String("path", "")),
	}
	if err := r.Err(); err != nil {
		return nil, err
	}
	switch {
	case c.Mount == "":
		r.Custom("Secrets Engine Mount required", "mount")
	case len(c.Mount) > 128:
		r.Custom("String must contain at most 128 character(s)", "mount")
	}
	switch {
	case c.Path == "":
		r.Custom("Path required", "path")
	case len(c.Path) > 128:
		r.Custom("String must contain at most 128 character(s)", "path")
	default:
		c.Path = edgeSlashes.ReplaceAllString(c.Path, "")
		if !validPath.MatchString(c.Path) {
			r.Custom(invalidPathMessage, "path")
		}
	}
	return r.Result(c)
}

type credentials struct {
	InstanceURL string `json:"instanceUrl"`
	Namespace   string `json:"namespace"`
	AccessToken string `json:"accessToken"`
	RoleID      string `json:"roleId"`
	SecretID    string `json:"secretId"`
}

type client struct {
	http   *http.Client
	base   string
	header http.Header
	mount  string
	path   string
	kvV2   bool
}

func (c *client) dataURL() string {
	if c.kvV2 {
		return c.base + "/v1/" + c.mount + "/data/" + c.path
	}
	return c.base + "/v1/" + c.mount + "/" + c.path
}

func open(ctx context.Context, deps *provider.Deps, s *provider.Sync) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid Hashicorp Vault sync destination config", Err: err}
	}
	var creds credentials
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	base := strings.TrimRight(creds.InstanceURL, "/")
	httpClient, err := deps.ClientFor(ctx, s.Connection, base)
	if err != nil {
		return nil, err
	}
	c := &client{
		http:   httpClient,
		base:   base,
		header: http.Header{},
		mount:  strings.TrimRight(cfg.Mount, "/"),
		path:   cfg.Path,
	}
	if creds.Namespace != "" {
		c.header.Set("X-Vault-Namespace", creds.Namespace)
	}
	token := creds.AccessToken
	if s.Connection.Method == "app-role" {
		var granted struct {
			Auth struct {
				ClientToken string `json:"client_token"`
			} `json:"auth"`
		}
		_, err := provider.Do(ctx, c.http, provider.Request{
			Method: http.MethodPost, URL: c.base + "/v1/auth/approle/login", Header: c.header.Clone(),
			Body: map[string]string{"role_id": creds.RoleID, "secret_id": creds.SecretID},
		}, &granted)
		if err != nil {
			return nil, err
		}
		token = granted.Auth.ClientToken
	}
	c.header.Set("X-Vault-Token", token)

	var mounts struct {
		Data map[string]struct {
			Options *struct {
				Version string `json:"version"`
			} `json:"options"`
		} `json:"data"`
	}
	if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: c.base + "/v1/sys/mounts", Header: c.header}, &mounts); err != nil {
		return nil, err
	}
	mount, ok := mounts.Data[c.mount+"/"]
	if !ok {
		return nil, fmt.Errorf("Mount '%s' not found", cfg.Mount)
	}
	c.kvV2 = mount.Options != nil && mount.Options.Version == "2"
	return c, nil
}

// list returns the path's secrets; a path that does not exist yet is empty, so the write creates it.
func (c *client) list(ctx context.Context) (map[string]string, error) {
	var v1 struct {
		Data map[string]string `json:"data"`
	}
	var v2 struct {
		Data struct {
			Data map[string]string `json:"data"`
		} `json:"data"`
	}
	out := any(&v1)
	if c.kvV2 {
		out = &v2
	}
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: c.dataURL(), Header: c.header}, out)
	if provider.StatusOf(err) == http.StatusNotFound {
		return map[string]string{}, nil
	}
	if err != nil {
		return nil, err
	}
	data := v1.Data
	if c.kvV2 {
		data = v2.Data.Data
	}
	if data == nil {
		data = map[string]string{}
	}
	return data, nil
}

// write stores the whole path; an empty KV v1 path must be deleted, since v1 refuses empty data.
func (c *client) write(ctx context.Context, data map[string]string) error {
	var err error
	switch {
	case len(data) == 0 && !c.kvV2:
		_, err = provider.Do(ctx, c.http, provider.Request{Method: http.MethodDelete, URL: c.base + "/v1/" + c.mount + "/" + c.path, Header: c.header}, nil)
		return err
	case c.kvV2:
		_, err = provider.Do(ctx, c.http, provider.Request{Method: http.MethodPost, URL: c.dataURL(), Header: c.header, Body: map[string]any{"data": data}}, nil)
	default:
		_, err = provider.Do(ctx, c.http, provider.Request{Method: http.MethodPost, URL: c.dataURL(), Header: c.header, Body: data}, nil)
	}
	if err != nil {
		return &provider.Error{Err: err}
	}
	return nil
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
	variables, err := c.list(ctx)
	if err != nil {
		return err
	}
	tainted := false
	for key, entry := range secrets {
		if current, ok := variables[key]; !ok || current != entry.Value {
			variables[key] = entry.Value
			tainted = true
		}
	}
	// TS returns here without writing the changes above; kept so a sync with deletion disabled
	// behaves the same in both backends.
	if s.Options.DisableSecretDeletion {
		return nil
	}
	for key := range variables {
		if _, keep := secrets[key]; !keep && provider.MatchesSchema(key, s.Environment, s.Options.KeySchema) {
			delete(variables, key)
			tainted = true
		}
	}
	if len(variables) == 0 && !c.kvV2 {
		return c.write(ctx, variables)
	}
	if !tainted {
		return nil
	}
	return c.write(ctx, variables)
}

func (destination) Get(ctx context.Context, deps *provider.Deps, s *provider.Sync) (provider.SecretMap, error) {
	c, err := open(ctx, deps, s)
	if err != nil {
		return nil, err
	}
	variables, err := c.list(ctx)
	if err != nil {
		return nil, err
	}
	out := make(provider.SecretMap, len(variables))
	for k, v := range variables {
		out[k] = provider.SecretEntry{Value: v}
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
	variables, err := c.list(ctx)
	if err != nil {
		return err
	}
	for key := range variables {
		if _, synced := secrets[key]; synced {
			delete(variables, key)
		}
	}
	if err := c.write(ctx, variables); err != nil {
		var syncErr *provider.Error
		if errors.As(err, &syncErr) {
			return err
		}
		return &provider.Error{Err: err}
	}
	return nil
}
