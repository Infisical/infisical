// Package onepassword syncs secrets to API Credential items of a 1Password Connect vault, one item
// per secret with the value in the field named by valueLabel.
//
// Spec: backend/src/services/secret-sync/1password.
package onepassword

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.OnePass,
		Connection:                 "1password",
		CanImportSecrets:           true,
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		Impl:                       destination{},
	})
}

// defaultValueLabel must not change: existing items store their value under it.
const defaultValueLabel = "value"

type config struct {
	VaultID    string `json:"vaultId"`
	ValueLabel string `json:"valueLabel,omitempty"`
}

func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	r := provider.NewConfigReader(raw)
	c := config{VaultID: strings.TrimSpace(r.String("vaultId", "")), ValueLabel: strings.TrimSpace(r.OptionalString("valueLabel", ""))}
	if err := r.Err(); err != nil {
		return nil, err
	}
	if c.VaultID == "" {
		r.Custom("Vault required", "vaultId")
	}
	return r.Result(c)
}


type item struct {
	ID      string           `json:"id"`
	Title   string           `json:"title"`
	Fields  []map[string]any `json:"fields"`
	value   string
	fieldID string
}

type client struct {
	http       *http.Client
	base       string
	token      string
	vault      string
	valueLabel string
}

func open(s *provider.Sync, deps *provider.Deps) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid 1Password sync destination config", Err: err}
	}
	var creds struct {
		InstanceURL string `json:"instanceUrl"`
		APIToken    string `json:"apiToken"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	label := cfg.ValueLabel
	if label == "" {
		label = defaultValueLabel
	}
	return &client{http: deps.HTTPClient, base: strings.TrimRight(creds.InstanceURL, "/"), token: creds.APIToken, vault: cfg.VaultID, valueLabel: label}, nil
}

func (c *client) itemsURL() string { return c.base + "/v1/vaults/" + url.PathEscape(c.vault) + "/items" }

func (c *client) header() http.Header {
	return http.Header{"Authorization": {"Bearer " + c.token}, "Accept": {"application/json"}}
}

// list returns the vault's API Credential items that have a value field, keyed by title, and the
// IDs of later items whose title repeats an earlier one.
func (c *client) list(ctx context.Context) (map[string]*item, map[string]string, error) {
	var summaries []struct {
		ID       string `json:"id"`
		Title    string `json:"title"`
		Category string `json:"category"`
	}
	if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: c.itemsURL(), Header: c.header()}, &summaries); err != nil {
		return nil, nil, err
	}
	items := map[string]*item{}
	duplicates := map[string]string{}
	for _, s := range summaries {
		if s.Category != "API_CREDENTIAL" {
			continue
		}
		if _, seen := items[s.Title]; seen {
			duplicates[s.ID] = s.Title
			continue
		}
		var full item
		if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: c.itemsURL() + "/" + url.PathEscape(s.ID), Header: c.header()}, &full); err != nil {
			return nil, nil, err
		}
		for _, f := range full.Fields {
			if f["label"] != c.valueLabel {
				continue
			}
			value, _ := f["value"].(string)
			id, _ := f["id"].(string)
			if value != "" && id != "" {
				full.value, full.fieldID = value, id
				items[s.Title] = &full
			}
			break
		}
	}
	return items, duplicates, nil
}

func (c *client) create(ctx context.Context, title, value string) error {
	body := map[string]any{
		"title": title, "category": "API_CREDENTIAL", "vault": map[string]any{"id": c.vault},
		"tags":   []string{"synced-from-infisical"},
		"fields": []map[string]any{{"label": c.valueLabel, "value": value, "type": "CONCEALED"}},
	}
	h := c.header()
	h.Set("Content-Type", "application/json")
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPost, URL: c.itemsURL(), Header: h, Body: body}, nil)
	return err
}

func (c *client) update(ctx context.Context, title, value string, existing *item) error {
	fields := []map[string]any{}
	for _, f := range existing.Fields {
		if f["label"] != c.valueLabel {
			fields = append(fields, f)
		}
	}
	fields = append(fields, map[string]any{"id": existing.fieldID, "label": c.valueLabel, "value": value, "type": "CONCEALED"})
	body := map[string]any{
		"id": existing.ID, "title": title, "category": "API_CREDENTIAL", "vault": map[string]any{"id": c.vault},
		"tags": []string{"synced-from-infisical"}, "fields": fields,
	}
	h := c.header()
	h.Set("Content-Type", "application/json")
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPut, URL: c.itemsURL() + "/" + url.PathEscape(existing.ID), Header: h, Body: body}, nil)
	return err
}

func (c *client) delete(ctx context.Context, id string) error {
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodDelete, URL: c.itemsURL() + "/" + url.PathEscape(id), Header: http.Header{"Authorization": {"Bearer " + c.token}}}, nil)
	return err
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
	items, duplicates, err := c.list(ctx)
	if err != nil {
		return err
	}
	for _, key := range provider.SortedKeys(secrets) {
		value := secrets[key].Value
		if existing, ok := items[key]; ok {
			err = c.update(ctx, key, value, existing)
		} else {
			err = c.create(ctx, key, value)
		}
		if err != nil {
			return &provider.Error{SecretKey: key, Err: err}
		}
	}
	if s.Options.DisableSecretDeletion {
		return nil
	}
	for id, key := range duplicates {
		if !provider.MatchesSchema(key, s.Environment, s.Options.KeySchema) {
			continue
		}
		if err := c.delete(ctx, id); err != nil {
			return &provider.Error{SecretKey: key, Err: err}
		}
	}
	for key, it := range items {
		if _, keep := secrets[key]; keep || !provider.MatchesSchema(key, s.Environment, s.Options.KeySchema) {
			continue
		}
		if err := c.delete(ctx, it.ID); err != nil {
			return &provider.Error{SecretKey: key, Err: err}
		}
	}
	return nil
}

func (destination) Get(ctx context.Context, deps *provider.Deps, s *provider.Sync) (provider.SecretMap, error) {
	c, err := open(s, deps)
	if err != nil {
		return nil, err
	}
	items, _, err := c.list(ctx)
	if err != nil {
		return nil, err
	}
	out := make(provider.SecretMap, len(items))
	for key, it := range items {
		out[key] = provider.SecretEntry{Value: it.value}
	}
	return out, nil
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
	items, _, err := c.list(ctx)
	if err != nil {
		return err
	}
	for key, it := range items {
		if _, ok := secrets[key]; !ok {
			continue
		}
		if err := c.delete(ctx, it.ID); err != nil {
			return &provider.Error{SecretKey: key, Err: err}
		}
	}
	return nil
}
