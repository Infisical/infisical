// Package netlify syncs secrets to the environment variables of a Netlify account, optionally scoped to a site,
// setting the value for one deploy context.
//
// Spec: backend/src/services/secret-sync/netlify.
package netlify

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.Netlify,
		Connection:                 "netlify",
		CanImportSecrets:           true,
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		Impl:                       destination{},
	})
}

const apiURL = "https://api.netlify.com/api/v1"

var contexts = []string{"all", "deploy-preview", "production", "branch-deploy", "dev", "branch"}

type config struct {
	AccountID   string  `json:"accountId"`
	AccountName *string `json:"accountName,omitempty"`
	SiteID      *string `json:"siteId,omitempty"`
	SiteName    *string `json:"siteName,omitempty"`
	Context     *string `json:"context,omitempty"`
}

func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	r := provider.NewConfigReader(raw)
	c := config{AccountID: r.String("accountId", "Account ID is required")}
	checkMax(r, "accountId", c.AccountID, "Account ID must be less than 255 characters")
	c.AccountName = optional(r, "accountName", "Account Name is required", "Account Name must be less than 255 characters")
	c.SiteID = optional(r, "siteId", "Site ID is required", "Site ID must be less than 255 characters")
	c.SiteName = optional(r, "siteName", "Site Name is required", "Site Name must be less than 255 characters")
	var context string
	if r.Decode("context", "string", &context) {
		c.Context = &context
		r.Enum("context", contexts, "")
	}
	return r.Result(c)
}

func optional(r *provider.ConfigReader, name, minMessage, maxMessage string) *string {
	var s string
	if !r.Decode(name, "string", &s) {
		return nil
	}
	if s == "" {
		r.Custom(minMessage, name)
	}
	checkMax(r, name, s, maxMessage)
	return &s
}

func checkMax(r *provider.ConfigReader, name, value, message string) {
	if len([]rune(value)) > 255 {
		r.Custom(message, name)
	}
}

type variableValue struct {
	ID        string `json:"id,omitempty"`
	Context   string `json:"context"`
	Value     string `json:"value"`
	CreatedAt string `json:"created_at,omitempty"`
}

type variable struct {
	Key      string          `json:"key"`
	IsSecret bool            `json:"is_secret"`
	Values   []variableValue `json:"values"`
}

type client struct {
	http   *http.Client
	header http.Header
	config config
}

var rateLimitWait = func(seconds int) time.Duration { return time.Duration(seconds) * time.Second }

func open(deps *provider.Deps, s *provider.Sync) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid Netlify sync destination config", Err: err}
	}
	var creds struct {
		AccessToken string `json:"accessToken"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	if s.Connection.Method != "access-token" {
		return nil, errors.New("Unsupported Netlify connection method")
	}
	return &client{http: deps.HTTPClient, header: http.Header{"Authorization": {"Bearer " + creds.AccessToken}}, config: cfg}, nil
}

func (c *client) context() string {
	if c.config.Context == nil {
		return ""
	}
	return *c.config.Context
}

func (c *client) query(withContext bool) string {
	q := url.Values{}
	if withContext && c.config.Context != nil {
		q.Set("context_name", *c.config.Context)
	}
	if c.config.SiteID != nil {
		q.Set("site_id", *c.config.SiteID)
	}
	if len(q) == 0 {
		return ""
	}
	return "?" + q.Encode()
}

func (c *client) envURL(key string) string {
	u := apiURL + "/accounts/" + url.PathEscape(c.config.AccountID) + "/env"
	if key != "" {
		u += "/" + url.PathEscape(key)
	}
	return u
}

// send retries Netlify's 429s up to three times, waiting as long as X-RateLimit-Remaining says (60 s by default).
func (c *client) send(ctx context.Context, r provider.Request, out any) error {
	r.Header = c.header
	for attempt := 0; ; attempt++ {
		_, err := provider.Do(ctx, c.http, r, out)
		var apiErr *provider.APIError
		if !errors.As(err, &apiErr) || apiErr.Status != http.StatusTooManyRequests {
			return err
		}
		if attempt >= 3 {
			return errors.New("Netlify rate limit reached. Wait a moment and try again.")
		}
		wait := 60
		if remaining, convErr := strconv.Atoi(apiErr.Header.Get("X-RateLimit-Remaining")); convErr == nil && remaining > 0 {
			wait = remaining + 1
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(rateLimitWait(wait)):
		}
	}
}

// ignoreNotFound treats a variable or value Netlify already deleted as gone.
func ignoreNotFound(err error) error {
	if provider.StatusOf(err) == http.StatusNotFound {
		return nil
	}
	return err
}

// syncError marks Netlify's 400s permanent: it answers 400 for variables it refuses to store.
func syncError(err error, key string) error {
	return &provider.Error{SecretKey: key, Err: err, Permanent: provider.StatusOf(err) == http.StatusBadRequest}
}

func (c *client) list(ctx context.Context, withContext bool) ([]variable, error) {
	var vars []variable
	if err := c.send(ctx, provider.Request{Method: http.MethodGet, URL: c.envURL("") + c.query(withContext)}, &vars); err != nil {
		return nil, syncError(err, "")
	}
	return vars, nil
}

func (c *client) deleteContextValue(ctx context.Context, v variable) error {
	var remaining int
	var target *variableValue
	for i := range v.Values {
		if v.Values[i].Context == c.context() {
			if target == nil {
				target = &v.Values[i]
			}
		} else {
			remaining++
		}
	}
	if target != nil && target.ID != "" {
		err := c.send(ctx, provider.Request{Method: http.MethodDelete, URL: c.envURL(v.Key) + "/value/" + url.PathEscape(target.ID) + c.query(true)}, nil)
		if err = ignoreNotFound(err); err != nil {
			return err
		}
	}
	if remaining == 0 {
		return ignoreNotFound(c.send(ctx, provider.Request{Method: http.MethodDelete, URL: c.envURL(v.Key) + c.query(true)}, nil))
	}
	return nil
}

type destination struct{}

func (destination) Get(ctx context.Context, deps *provider.Deps, s *provider.Sync) (provider.SecretMap, error) {
	c, err := open(deps, s)
	if err != nil {
		return nil, err
	}
	vars, err := c.list(ctx, true)
	if err != nil {
		return nil, err
	}
	out := provider.SecretMap{}
	for _, v := range vars {
		if v.IsSecret {
			continue
		}
		values := v.Values
		sort.SliceStable(values, func(i, j int) bool { return numeric(values[i].CreatedAt) > numeric(values[j].CreatedAt) })
		var latest string
		if len(values) > 0 {
			latest = values[0].Value
		}
		out[v.Key] = provider.SecretEntry{Value: latest}
	}
	return out, nil
}

// numeric mirrors Number(created_at): Netlify's ISO timestamps are NaN, so the sort keeps API order.
func numeric(s string) float64 {
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0
	}
	return f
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
	vars, err := c.list(ctx, false)
	if err != nil {
		return err
	}
	existing := make(map[string]variable, len(vars))
	for _, v := range vars {
		existing[v.Key] = v
	}
	keys := provider.SortedKeys(secrets)
	for _, key := range keys {
		if _, ok := existing[key]; ok {
			continue
		}
		body := []variable{{Key: key, Values: []variableValue{{Context: c.context(), Value: secrets[key].Value}}}}
		if err := c.send(ctx, provider.Request{Method: http.MethodPost, URL: c.envURL("") + c.query(true), Body: body}, nil); err != nil {
			return syncError(err, key)
		}
	}
	for _, key := range keys {
		if _, ok := existing[key]; !ok {
			continue
		}
		body := map[string]string{"context": c.context(), "value": secrets[key].Value}
		if err := c.send(ctx, provider.Request{Method: http.MethodPatch, URL: c.envURL(key) + c.query(true), Body: body}, nil); err != nil {
			return syncError(err, key)
		}
	}
	if s.Options.DisableSecretDeletion {
		return nil
	}
	for _, v := range vars {
		if _, keep := secrets[v.Key]; keep || !provider.MatchesSchema(v.Key, s.Environment, s.Options.KeySchema) || !c.hasContextValue(v) {
			continue
		}
		if err := c.deleteContextValue(ctx, v); err != nil {
			return syncError(err, v.Key)
		}
	}
	return nil
}

func (c *client) hasContextValue(v variable) bool {
	for _, value := range v.Values {
		if value.Context == c.context() {
			return true
		}
	}
	return false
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
	vars, err := c.list(ctx, false)
	if err != nil {
		return err
	}
	for _, v := range vars {
		if _, synced := secrets[v.Key]; !synced {
			continue
		}
		if err := c.deleteContextValue(ctx, v); err != nil {
			return &provider.Error{SecretKey: v.Key, Err: err}
		}
	}
	return nil
}
