// Package gitlab syncs secrets to GitLab CI/CD variables of a project or a group.
//
// Spec: backend/src/services/secret-sync/gitlab.
package gitlab

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.GitLab,
		Connection:                 "gitlab",
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		Impl:                       destination{},
	})
}

const (
	scopeProject = "project"
	scopeGroup   = "group"
)

type config struct {
	Scope                string `json:"scope"`
	ProjectID            string `json:"projectId,omitempty"`
	ProjectName          string `json:"projectName,omitempty"`
	GroupID              string `json:"groupId,omitempty"`
	GroupName            string `json:"groupName,omitempty"`
	TargetEnvironment    string `json:"targetEnvironment"`
	ShouldProtectSecrets bool   `json:"shouldProtectSecrets"`
	ShouldMaskSecrets    bool   `json:"shouldMaskSecrets"`
	ShouldHideSecrets    bool   `json:"shouldHideSecrets"`
}

func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	r := provider.NewConfigReader(raw)
	scope, ok := r.Discriminator("scope", []string{scopeProject, scopeGroup})
	if !ok {
		return nil, r.Err()
	}
	c := config{Scope: scope}
	if scope == scopeProject {
		c.ProjectID = r.String("projectId", "Project ID is required")
		c.ProjectName = r.String("projectName", "Project name is required")
	} else {
		c.GroupID = r.String("groupId", "Group ID is required")
		c.GroupName = r.String("groupName", "Group name is required")
	}
	c.TargetEnvironment = r.OptionalString("targetEnvironment", "*")
	c.ShouldProtectSecrets = r.Bool("shouldProtectSecrets", false)
	c.ShouldMaskSecrets = r.Bool("shouldMaskSecrets", false)
	c.ShouldHideSecrets = r.Bool("shouldHideSecrets", false)
	return r.Result(c)
}

type credentials struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	ExpiresAt    string `json:"expiresAt"`
	InstanceURL  string `json:"instanceUrl"`
}

type variable struct {
	Key              string `json:"key"`
	Value            string `json:"value"`
	EnvironmentScope string `json:"environment_scope"`
	Protected        bool   `json:"protected"`
	Masked           bool   `json:"masked"`
	Hidden           bool   `json:"hidden"`
}

type client struct {
	http     *http.Client
	base     string
	header   http.Header
	config   config
	resource string
}

func (c *client) collection() string {
	if c.config.Scope == scopeProject {
		return c.base + "/projects/" + url.PathEscape(c.config.ProjectID) + "/variables"
	}
	return c.base + "/groups/" + url.PathEscape(c.config.GroupID) + "/variables"
}

func open(ctx context.Context, deps *provider.Deps, s *provider.Sync) (*client, error) {
	var c config
	if err := json.Unmarshal(s.DestinationConfig, &c); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid GitLab sync destination config", Err: err}
	}
	var creds credentials
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	token := creds.AccessToken
	oauth := s.Connection.Method == "oauth"
	if oauth && creds.RefreshToken != "" {
		if expires, err := time.Parse(time.RFC3339Nano, creds.ExpiresAt); err == nil && expires.Before(time.Now()) {
			if token, err = deps.RefreshOAuthToken(ctx, s.Connection); err != nil {
				return nil, err
			}
		}
	}
	base := strings.TrimRight(creds.InstanceURL, "/")
	if base == "" {
		base = "https://gitlab.com"
	}
	header := http.Header{"Accept": {"application/json"}}
	if oauth {
		header.Set("Authorization", "Bearer "+token)
	} else {
		header.Set("Private-Token", token)
	}
	httpClient, err := deps.ClientFor(ctx, s.Connection, base)
	if err != nil {
		return nil, err
	}
	return &client{http: httpClient, base: base + "/api/v4", header: header, config: c}, nil
}

// gitbeakerError renders a failed call the way the TS sync does with a GitbeakerRequestError: the
// status text, then GitLab's own description unless the call was simply unauthorized.
func gitbeakerError(action string, err error) error {
	var apiErr *provider.APIError
	if !errors.As(err, &apiErr) {
		return err
	}
	message := http.StatusText(apiErr.Status)
	out := fmt.Sprintf("Failed to %s: %s", action, message)
	if description := describe(apiErr.Body); description != "" && message != "Unauthorized" {
		out += ". Cause: " + description
	}
	return errors.New(out)
}

func describe(body any) string {
	m, ok := body.(map[string]any)
	if !ok {
		if s, ok := body.(string); ok {
			return s
		}
		return ""
	}
	for _, key := range []string{"message", "error_description", "error"} {
		switch v := m[key].(type) {
		case string:
			return v
		case nil:
		default:
			b, _ := json.Marshal(v)
			return string(b)
		}
	}
	return ""
}

func (c *client) list(ctx context.Context) ([]variable, error) {
	var all []variable
	for page := 1; page > 0; {
		var batch []variable
		res, err := provider.Do(ctx, c.http, provider.Request{
			Method: http.MethodGet, URL: fmt.Sprintf("%s?page=%d&per_page=100", c.collection(), page), Header: c.header,
		}, &batch)
		if err != nil {
			return nil, &provider.Error{Err: gitbeakerError("fetch variables", err)}
		}
		all = append(all, batch...)
		page, _ = strconv.Atoi(res.Header.Get("X-Next-Page"))
	}
	if env := c.config.TargetEnvironment; env != "" {
		filtered := all[:0]
		for _, v := range all {
			if v.EnvironmentScope == env {
				filtered = append(filtered, v)
			}
		}
		all = filtered
	}
	return all, nil
}

func (c *client) create(ctx context.Context, key, value string) error {
	scope := c.config.TargetEnvironment
	if scope == "" {
		scope = "*"
	}
	body := map[string]any{
		"key": key, "value": value, "variable_type": "env_var", "environment_scope": scope,
		"protected": c.config.ShouldProtectSecrets, "masked": c.config.ShouldMaskSecrets, "raw": false,
	}
	if c.config.Scope == scopeProject || c.config.ShouldHideSecrets {
		body["masked_and_hidden"] = c.config.ShouldHideSecrets
	}
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPost, URL: c.collection(), Header: c.header, Body: body}, nil)
	if err != nil {
		return &provider.Error{SecretKey: key, Err: gitbeakerError("create variable", err)}
	}
	return nil
}

func (c *client) update(ctx context.Context, key, value string, masked bool) error {
	env := c.config.TargetEnvironment
	body := map[string]any{"value": value, "protected": c.config.ShouldProtectSecrets, "masked": masked}
	if env != "" {
		body["environment_scope"] = env
	} else {
		env = "*"
	}
	body["filter"] = map[string]string{"environment_scope": env}
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodPut, URL: c.collection() + "/" + url.PathEscape(key), Header: c.header, Body: body}, nil)
	if err != nil {
		return &provider.Error{SecretKey: key, Err: gitbeakerError("update variable", err)}
	}
	return nil
}

func (c *client) remove(ctx context.Context, key string) error {
	endpoint := c.collection() + "/" + url.PathEscape(key)
	if c.config.Scope == scopeProject && c.config.TargetEnvironment != "" {
		endpoint += "?" + url.Values{"filter[environment_scope]": {c.config.TargetEnvironment}}.Encode()
	}
	_, err := provider.Do(ctx, c.http, provider.Request{Method: http.MethodDelete, URL: endpoint, Header: c.header}, nil)
	if err != nil {
		return &provider.Error{SecretKey: key, Err: gitbeakerError("delete variable", err)}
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
	current, err := c.list(ctx)
	if err != nil {
		return err
	}
	existing := make(map[string]variable, len(current))
	for _, v := range current {
		existing[v.Key] = v
	}
	cfg := c.config
	for _, key := range provider.SortedKeys(secrets) {
		value := secrets[key].Value
		if len(value) < 8 && cfg.ShouldMaskSecrets {
			return &provider.Error{SecretKey: key, Message: fmt.Sprintf(
				"Secret %s is too short to be masked. GitLab requires a minimum of 8 characters for masked secrets.", key)}
		}
		v, found := existing[key]
		switch {
		case !found:
			err = c.create(ctx, key, value)
		case v.Value != value || v.EnvironmentScope != cfg.TargetEnvironment || v.Protected != cfg.ShouldProtectSecrets || v.Masked != cfg.ShouldMaskSecrets:
			err = c.update(ctx, key, value, cfg.ShouldMaskSecrets || v.Hidden)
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
		if err := c.remove(ctx, v.Key); err != nil {
			return err
		}
	}
	return nil
}

func (destination) Get(context.Context, *provider.Deps, *provider.Sync) (provider.SecretMap, error) {
	return nil, provider.NoImport(provider.GitLab)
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
	current, err := c.list(ctx)
	if err != nil {
		return err
	}
	present := make(map[string]bool, len(current))
	for _, v := range current {
		present[v.Key] = true
	}
	for _, key := range provider.SortedKeys(secrets) {
		if !present[key] {
			continue
		}
		if err := c.remove(ctx, key); err != nil {
			return err
		}
	}
	return nil
}
