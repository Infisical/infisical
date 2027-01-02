// Package supabase syncs secrets to the Edge Function secrets of a Supabase project, in batches of 100.
//
// Spec: backend/src/services/secret-sync/supabase.
package supabase

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.Supabase,
		Connection:                 "supabase",
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		Impl:                       destination{},
	})
}

const batchSize = 100

// Supabase manages these itself; a sync never deletes them.
var internalSecrets = map[string]bool{
	"SUPABASE_URL": true, "SUPABASE_ANON_KEY": true, "SUPABASE_SERVICE_ROLE_KEY": true, "SUPABASE_DB_URL": true,
}

type config struct {
	ProjectID   string `json:"projectId"`
	ProjectName string `json:"projectName"`
}

func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	r := provider.NewConfigReader(raw)
	c := config{
		ProjectID:   r.String("projectId", "Project ID is required"),
		ProjectName: r.String("projectName", "Project Name is required"),
	}
	if len([]rune(c.ProjectID)) > 255 {
		r.Custom("String must contain at most 255 character(s)", "projectId")
	}
	if len([]rune(c.ProjectName)) > 255 {
		r.Custom("String must contain at most 255 character(s)", "projectName")
	}
	return r.Result(c)
}

type secret struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type client struct {
	http   *http.Client
	url    string
	header http.Header
}

var rateLimitWait = time.Minute

func open(deps *provider.Deps, s *provider.Sync) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid Supabase sync destination config", Err: err}
	}
	var creds struct {
		AccessKey   string `json:"accessKey"`
		InstanceURL string `json:"instanceUrl"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	if s.Connection.Method != "access-token" {
		return nil, errors.New("Unsupported Supabase connection method")
	}
	base := strings.TrimRight(creds.InstanceURL, "/")
	if base == "" {
		base = "https://api.supabase.com"
	}
	return &client{
		http:   deps.HTTPClient,
		url:    base + "/v1/projects/" + url.PathEscape(cfg.ProjectID) + "/secrets",
		header: http.Header{"Authorization": {"Bearer " + creds.AccessKey}},
	}, nil
}

// send retries Supabase's 429s a minute apart, four times; the last 429 is then taken as success, as in TS.
func (c *client) send(ctx context.Context, method string, body any, out any) error {
	for attempt := 0; ; attempt++ {
		_, err := provider.Do(ctx, c.http, provider.Request{Method: method, URL: c.url, Header: c.header, Body: body}, out)
		if provider.StatusOf(err) != http.StatusTooManyRequests {
			return err
		}
		if attempt > 3 {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(rateLimitWait):
		}
	}
}

func (c *client) list(ctx context.Context) ([]secret, error) {
	var secrets []secret
	err := c.send(ctx, http.MethodGet, nil, &secrets)
	return secrets, err
}

func (c *client) deleteBatches(ctx context.Context, names []string) error {
	for start := 0; start < len(names); start += batchSize {
		batch := names[start:min(start+batchSize, len(names))]
		if err := c.send(ctx, http.MethodDelete, batch, nil); err != nil {
			return &provider.Error{SecretKey: batch[0], Err: err}
		}
	}
	return nil
}

type destination struct{}

func (destination) Get(context.Context, *provider.Deps, *provider.Sync) (provider.SecretMap, error) {
	return nil, provider.NoImport(provider.Supabase)
}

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
	keys := provider.SortedKeys(secrets)
	for start := 0; start < len(keys); start += batchSize {
		var batch []secret
		for _, key := range keys[start:min(start+batchSize, len(keys))] {
			batch = append(batch, secret{Name: key, Value: secrets[key].Value})
		}
		if err := c.send(ctx, http.MethodPost, batch, nil); err != nil {
			return &provider.Error{SecretKey: batch[0].Name, Err: err}
		}
	}
	if s.Options.DisableSecretDeletion {
		return nil
	}
	var stale []string
	for _, v := range current {
		if _, keep := secrets[v.Name]; keep || internalSecrets[v.Name] || !provider.MatchesSchema(v.Name, s.Environment, s.Options.KeySchema) {
			continue
		}
		stale = append(stale, v.Name)
	}
	sort.Strings(stale)
	return c.deleteBatches(ctx, stale)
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
	var synced []string
	for _, v := range current {
		if _, ok := secrets[v.Name]; ok && !internalSecrets[v.Name] {
			synced = append(synced, v.Name)
		}
	}
	sort.Strings(synced)
	return c.deleteBatches(ctx, synced)
}
