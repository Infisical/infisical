// Package vercel syncs secrets to Vercel, either to one environment of a project or to team-level
// shared environment variables.
//
// A sync only touches records it owns: a project record scoped to exactly its environment (and
// preview branch), or a shared variable whose targets, projects and custom-environment flag equal
// the sync's. Records that also cover other environments are detached from the sync's environment
// rather than overwritten.
//
// Spec: backend/src/services/secret-sync/vercel.
package vercel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.Vercel,
		Connection:                 "vercel",
		CanImportSecrets:           true,
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		Impl:                       destination{},
	})
}

const apiURL = "https://api.vercel.com"

const (
	scopeProject = "project"
	scopeTeam    = "team"
)

const (
	envDevelopment = "development"
	envPreview     = "preview"
	envProduction  = "production"
)

var defaultEnvironments = []string{envDevelopment, envPreview, envProduction}

func isDefaultEnvironment(env string) bool {
	return env == envDevelopment || env == envPreview || env == envProduction
}

const (
	maxRetries             = 5
	maxRateLimitDelay      = 60 * time.Second
	minRateLimitDelay      = 3 * time.Second
	rateLimitJitterRatio   = 0.5
	ongoingUpdateDelay     = time.Second
	writeBatchSize         = 100
	replacementBatchSize   = 10
	perVariableConcurrency = 5
)

// Vercel codes a retry cannot fix; the sync stops retrying and shows Vercel's message.
var nonRetryableCodes = map[string]bool{"bad_request": true, "env_key_invalid_characters": true, "envs_size_too_large": true}

var namePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

const nameRule = "Vercel environment variable names can only contain letters, digits, and underscores, and can't start with a digit."

const sensitiveDevelopmentMessage = "Marking secrets as sensitive in Vercel is not supported for development environments."

func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	r := provider.NewConfigReader(raw)
	scope, ok := r.Discriminator("scope", []string{scopeProject, scopeTeam})
	if !ok {
		return nil, r.Err()
	}
	if scope == scopeProject {
		c := struct {
			Scope     string `json:"scope"`
			App       string `json:"app"`
			AppName   string `json:"appName"`
			Env       string `json:"env"`
			Branch    string `json:"branch,omitempty"`
			TeamID    string `json:"teamId"`
			Sensitive bool   `json:"sensitive"`
		}{
			Scope:     scope,
			App:       r.String("app", "App ID is required"),
			AppName:   r.String("appName", "App Name is required"),
			Env:       r.String("env", ""),
			Branch:    r.OptionalString("branch", ""),
			TeamID:    r.String("teamId", ""),
			Sensitive: r.Bool("sensitive", false),
		}
		if r.Err() == nil && c.Sensitive && c.Env == envDevelopment {
			r.Custom(sensitiveDevelopmentMessage, "sensitive")
		}
		return r.Result(c)
	}
	c := struct {
		Scope                        string    `json:"scope"`
		TeamID                       string    `json:"teamId"`
		TeamName                     string    `json:"teamName,omitempty"`
		TargetEnvironments           []string  `json:"targetEnvironments"`
		ApplyToAllCustomEnvironments bool      `json:"applyToAllCustomEnvironments"`
		TargetProjects               *[]string `json:"targetProjects,omitempty"`
		Sensitive                    bool      `json:"sensitive"`
	}{
		Scope:    scope,
		TeamID:   r.String("teamId", "Team ID is required"),
		TeamName: r.OptionalString("teamName", ""),
	}
	c.TargetEnvironments, _ = r.EnumList("targetEnvironments", defaultEnvironments)
	if c.TargetEnvironments == nil {
		c.TargetEnvironments = []string{}
	}
	c.ApplyToAllCustomEnvironments = r.Bool("applyToAllCustomEnvironments", false)
	var projects []string
	if r.Decode("targetProjects", "array", &projects) {
		if projects == nil {
			projects = []string{}
		}
		c.TargetProjects = &projects
	}
	c.Sensitive = r.Bool("sensitive", false)
	if r.Err() == nil && len(c.TargetEnvironments) == 0 && !c.ApplyToAllCustomEnvironments {
		r.Custom("At least one target environment or applyToAllCustomEnvironments must be set.", "targetEnvironments")
	}
	return r.Result(c)
}

type client struct {
	http   *http.Client
	header http.Header
	logger *slog.Logger
}

func (c *client) do(ctx context.Context, method, url string, body, out any) error {
	_, err := provider.Do(ctx, c.http, provider.Request{Method: method, URL: url, Header: c.header, Body: body}, out)
	return err
}

type config struct {
	scope   string
	project projectConfig
	team    teamConfig
}

func open(deps *provider.Deps, s *provider.Sync) (*client, config, error) {
	var cfg config
	var scope struct {
		Scope string `json:"scope"`
	}
	err := json.Unmarshal(s.DestinationConfig, &scope)
	if err == nil {
		err = json.Unmarshal(s.DestinationConfig, &cfg.project)
	}
	if err == nil {
		err = json.Unmarshal(s.DestinationConfig, &cfg.team)
	}
	if err != nil {
		return nil, cfg, &provider.Error{Permanent: true, Message: "Invalid Vercel sync destination config", Err: err}
	}
	if scope.Scope != scopeProject && scope.Scope != scopeTeam {
		return nil, cfg, &provider.Error{Permanent: true, Message: "Invalid scope for Vercel secret sync"}
	}
	cfg.scope = scope.Scope
	var creds struct {
		APIToken string `json:"apiToken"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	return &client{http: deps.HTTPClient, logger: deps.Logger, header: http.Header{
		"Authorization":   {"Bearer " + creds.APIToken},
		"Accept-Encoding": {"application/json"},
	}}, cfg, nil
}

var sleep = func(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func jitter(d time.Duration) time.Duration {
	return d + time.Duration(rand.Float64()*float64(d)*rateLimitJitterRatio)
}

func rateLimitDelay(header http.Header) time.Duration {
	retryAfter := strings.TrimSpace(header.Get("Retry-After"))
	if retryAfter == "" {
		return jitter(maxRateLimitDelay)
	}
	var d time.Duration
	if seconds, err := strconv.ParseFloat(retryAfter, 64); err == nil {
		d = time.Duration(seconds * float64(time.Second))
	} else if at, err := http.ParseTime(retryAfter); err == nil {
		d = time.Until(at)
	} else {
		return jitter(maxRateLimitDelay)
	}
	return jitter(min(max(d, minRateLimitDelay), maxRateLimitDelay))
}

// vercelError reads the {"error":{"code","message"}} body Vercel sends with a failure.
func vercelError(err error) (code, message string, ok bool) {
	var apiErr *provider.APIError
	if !errors.As(err, &apiErr) {
		return "", "", false
	}
	body, _ := apiErr.Body.(map[string]any)
	e, _ := body["error"].(map[string]any)
	if c, ok := e["code"]; ok && c != nil {
		code = fmt.Sprint(c)
	}
	message, _ = e["message"].(string)
	return code, message, true
}

// withRetry retries rate limits and writes refused because another update to the project is running.
func withRetry(ctx context.Context, fn func() error) error {
	for attempt := 0; ; attempt++ {
		err := fn()
		if err == nil || attempt >= maxRetries {
			return err
		}
		var apiErr *provider.APIError
		if !errors.As(err, &apiErr) {
			return err
		}
		var wait time.Duration
		switch code, _, _ := vercelError(err); {
		case apiErr.Status == http.StatusTooManyRequests:
			wait = rateLimitDelay(apiErr.Header)
		case apiErr.Status == http.StatusBadRequest && code == "envs_ongoing_update":
			wait = time.Duration(float64(ongoingUpdateDelay) * (1 + rand.Float64()*2))
		default:
			return err
		}
		if err := sleep(ctx, wait); err != nil {
			return err
		}
	}
}

func syncError(err error, secretKey string) *provider.Error {
	code, message, _ := vercelError(err)
	permanent := nonRetryableCodes[strings.ToLower(code)]
	if !permanent {
		message = ""
	}
	return &provider.Error{SecretKey: secretKey, Permanent: permanent, Message: message, Err: err}
}

// readError keeps a retryable read failure as it is and turns a permanent one into a sync error.
func readError(err error, secretKey string) error {
	if se := syncError(err, secretKey); se.Permanent {
		return se
	}
	return err
}

func assertNames(secrets provider.SecretMap) error {
	var invalid []string
	for _, key := range provider.SortedKeys(secrets) {
		if !namePattern.MatchString(key) {
			invalid = append(invalid, `"`+key+`"`)
		}
	}
	if len(invalid) == 0 {
		return nil
	}
	return &provider.Error{
		SecretKey: strings.Trim(invalid[0], `"`),
		Permanent: true,
		Message:   nameRule + " Rename the secrets that failed this check: " + strings.Join(invalid, ", ") + ".",
	}
}

// failure is one item Vercel refused in a batch write.
type failure struct {
	ID    *string `json:"id"`
	Error *struct {
		Code      any     `json:"code"`
		Message   string  `json:"message"`
		EnvVarKey *string `json:"envVarKey"`
	} `json:"error"`
}

func (f failure) code() string {
	if f.Error == nil || f.Error.Code == nil {
		return ""
	}
	return strings.ToLower(fmt.Sprint(f.Error.Code))
}

type batchResult struct {
	Failed []failure `json:"failed"`
}

func failuresOf(err error) []failure {
	var apiErr *provider.APIError
	if !errors.As(err, &apiErr) {
		return nil
	}
	raw, _ := json.Marshal(apiErr.Body)
	var res batchResult
	_ = json.Unmarshal(raw, &res)
	return res.Failed
}

// sendInBatches writes items [lo, hi) per call, collecting the items Vercel refused, whether it
// answered 2xx with a failed list or refused the whole batch with one.
func sendInBatches(ctx context.Context, n, size int, send func(lo, hi int) ([]failure, error), keyOf func(i int) string) ([]failure, error) {
	var all []failure
	for lo := 0; lo < n; lo += size {
		hi := min(lo+size, n)
		var got []failure
		err := withRetry(ctx, func() error {
			var err error
			got, err = send(lo, hi)
			return err
		})
		if err != nil {
			got = failuresOf(err)
			if len(got) == 0 {
				key := ""
				if hi-lo == 1 {
					key = keyOf(lo)
				}
				return nil, syncError(err, key)
			}
		}
		all = append(all, got...)
	}
	return all, nil
}

func batchError(failures []failure, permanent bool, action string, keyByID map[string]string) error {
	if len(failures) == 0 {
		return nil
	}
	first := failures[0]
	message := "Vercel rejected the request."
	key := ""
	if first.Error != nil {
		if first.Error.Message != "" {
			message = first.Error.Message
		}
		if first.Error.EnvVarKey != nil {
			key = *first.Error.EnvVarKey
		}
	}
	if key == "" && first.ID != nil {
		key = keyByID[*first.ID]
	}
	if action != "" {
		message = "Failed to " + action + ": " + message
	}
	if len(failures) > 1 {
		message = fmt.Sprintf("%s (%d more failed)", message, len(failures)-1)
	}
	return &provider.Error{SecretKey: key, Permanent: permanent, Message: message}
}

func setsEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	in := make(map[string]bool, len(b))
	for _, v := range b {
		in[v] = true
	}
	for _, v := range a {
		if !in[v] {
			return false
		}
	}
	return true
}

func without(list []string, drop func(string) bool) []string {
	out := []string{}
	for _, v := range list {
		if !drop(v) {
			out = append(out, v)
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
	if err := assertNames(secrets); err != nil {
		return err
	}
	c, cfg, err := open(deps, s)
	if err != nil {
		return err
	}
	if cfg.scope == scopeTeam {
		return (&team{c: c, cfg: cfg.team}).sync(ctx, s, secrets)
	}
	return (&project{c: c, cfg: cfg.project}).sync(ctx, s, secrets)
}

func (destination) Get(ctx context.Context, deps *provider.Deps, s *provider.Sync) (provider.SecretMap, error) {
	c, cfg, err := open(deps, s)
	if err != nil {
		return nil, err
	}
	if cfg.scope == scopeTeam {
		return (&team{c: c, cfg: cfg.team}).get(ctx)
	}
	return (&project{c: c, cfg: cfg.project}).get(ctx)
}

func (destination) Remove(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, cfg, err := open(deps, s)
	if err != nil {
		return err
	}
	if cfg.scope == scopeTeam {
		return (&team{c: c, cfg: cfg.team}).remove(ctx, secrets)
	}
	return (&project{c: c, cfg: cfg.project}).remove(ctx, secrets)
}
