// Package terraformcloud syncs secrets to Terraform Cloud variables of a workspace or a variable set. Every
// variable it creates is sensitive, so none can be read back.
//
// Spec: backend/src/services/secret-sync/terraform-cloud.
package terraformcloud

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.TerraformCloud,
		Connection:                 "terraform-cloud",
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		Impl:                       destination{},
	})
}

const apiURL = "https://app.terraform.io/api/v2"

const maxDescriptionLength = 512

const (
	scopeVariableSet = "variable-set"
	scopeWorkspace   = "workspace"
)

type config struct {
	Scope           string `json:"scope"`
	VariableSetName string `json:"variableSetName,omitempty"`
	VariableSetID   string `json:"variableSetId,omitempty"`
	WorkspaceName   string `json:"workspaceName,omitempty"`
	WorkspaceID     string `json:"workspaceId,omitempty"`
	Category        string `json:"category"`
}

func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	r := provider.NewConfigReader(raw)
	scope, ok := r.Discriminator("scope", []string{scopeVariableSet, scopeWorkspace})
	if !ok {
		return nil, r.Err()
	}
	c := config{Scope: scope}
	if scope == scopeVariableSet {
		c.VariableSetName = r.String("variableSetName", "Variable set name is required")
		c.VariableSetID = r.String("variableSetId", "Variable set ID is required")
	} else {
		c.WorkspaceName = r.String("workspaceName", "Workspace name is required")
		c.WorkspaceID = r.String("workspaceId", "Workspace ID is required")
	}
	c.Category = r.Enum("category", []string{"env", "terraform"}, "")
	return r.Result(c)
}

type variable struct {
	ID  string
	Key string
}

type client struct {
	http   *http.Client
	header http.Header
	vars   string
	config config
}

func open(deps *provider.Deps, s *provider.Sync) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid Terraform Cloud sync destination config", Err: err}
	}
	var creds struct {
		APIToken string `json:"apiToken"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	vars := apiURL + "/workspaces/" + url.PathEscape(cfg.WorkspaceID) + "/vars"
	if cfg.Scope == scopeVariableSet {
		vars = apiURL + "/varsets/" + url.PathEscape(cfg.VariableSetID) + "/relationships/vars"
	}
	return &client{http: deps.HTTPClient, vars: vars, config: cfg, header: http.Header{
		"Authorization": {"Bearer " + creds.APIToken},
		"Content-Type":  {"application/vnd.api+json"},
	}}, nil
}

func (c *client) list(ctx context.Context) ([]variable, error) {
	var out []variable
	for next := c.vars; next != ""; {
		var page struct {
			Data []struct {
				ID         string `json:"id"`
				Attributes struct {
					Key string `json:"key"`
				} `json:"attributes"`
			} `json:"data"`
			Links struct {
				Next *string `json:"next"`
			} `json:"links"`
		}
		if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodGet, URL: next, Header: c.header}, &page); err != nil {
			return nil, err
		}
		for _, v := range page.Data {
			out = append(out, variable{ID: v.ID, Key: v.Attributes.Key})
		}
		next = ""
		if page.Links.Next != nil {
			next = *page.Links.Next
		}
	}
	return out, nil
}

func description(entry provider.SecretEntry) string {
	d := []rune(entry.Comment)
	if len(d) > maxDescriptionLength {
		d = d[:maxDescriptionLength]
	}
	return string(d)
}

func (c *client) create(ctx context.Context, key string, entry provider.SecretEntry) error {
	body := map[string]any{"data": map[string]any{"type": "vars", "attributes": map[string]any{
		"key": key, "value": entry.Value, "description": description(entry), "category": c.config.Category, "sensitive": true,
	}}}
	if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPost, URL: c.vars, Header: c.header, Body: body}, nil); err != nil {
		return &provider.Error{SecretKey: key, Err: err}
	}
	return nil
}

func (c *client) update(ctx context.Context, v variable, entry provider.SecretEntry) error {
	body := map[string]any{"data": map[string]any{"type": "vars", "id": v.ID, "attributes": map[string]any{
		"value": entry.Value, "description": description(entry), "category": c.config.Category,
	}}}
	if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPatch, URL: c.vars + "/" + url.PathEscape(v.ID), Header: c.header, Body: body}, nil); err != nil {
		return &provider.Error{SecretKey: v.Key, Err: err}
	}
	return nil
}

func (c *client) remove(ctx context.Context, v variable) error {
	if _, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodDelete, URL: c.vars + "/" + url.PathEscape(v.ID), Header: c.header}, nil); err != nil {
		return &provider.Error{SecretKey: v.Key, Err: err}
	}
	return nil
}

type destination struct{}

func (destination) Get(context.Context, *provider.Deps, *provider.Sync) (provider.SecretMap, error) {
	return nil, provider.NoImport(provider.TerraformCloud)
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
	byKey := make(map[string]variable, len(current))
	for _, v := range current {
		byKey[v.Key] = v
	}
	for _, key := range provider.SortedKeys(secrets) {
		if v, ok := byKey[key]; ok {
			err = c.update(ctx, v, secrets[key])
		} else {
			err = c.create(ctx, key, secrets[key])
		}
		if err != nil {
			return err
		}
	}
	if s.Options.DisableSecretDeletion {
		return nil
	}
	for _, v := range current {
		if _, keep := secrets[v.Key]; keep || !provider.MatchesSchema(v.Key, s.Environment, s.Options.KeySchema) {
			continue
		}
		if err := c.remove(ctx, v); err != nil {
			return err
		}
	}
	return nil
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
		if err := c.remove(ctx, v); err != nil {
			return err
		}
	}
	return nil
}
