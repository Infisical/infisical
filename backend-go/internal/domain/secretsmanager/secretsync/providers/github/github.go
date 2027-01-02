// Package github syncs secrets to GitHub Actions, Dependabot and Codespaces secrets at the
// organization, repository or repository environment level.
//
// Spec: backend/src/services/secret-sync/github.
package github

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"golang.org/x/crypto/nacl/box"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/platform/errutil"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.GitHub,
		Connection:                 "github",
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		CheckConfig:                checkConfig,
		Impl:                       destination{},
	})
}

type secretTypeDefinition struct {
	name        string
	pathSegment string
	orgPerm     string
	repoPerm    string
	orgLimit    int
	repoLimit   int
}

var secretTypeDefinitions = map[secretType]secretTypeDefinition{
	secretTypeActions: {"Actions", "actions", "Secrets", "Secrets", 1000, 100},
	// GitHub publishes no Dependabot-specific limits, so these mirror the Actions limits.
	secretTypeDependabot: {"Dependabot", "dependabot", "Organization dependabot secrets", "Dependabot secrets", 1000, 100},
	secretTypeCodespaces: {"Codespaces", "codespaces", "Organization codespaces secrets", "Codespaces secrets", 100, 100},
}

const codespacesOnServerMessage = "Codespaces secrets are not available on GitHub Enterprise Server. Choose the Actions or Dependabot secret type, or use a GitHub.com connection."

const secretNameRule = "GitHub does not accept secret names unless they contain only letters, digits, and underscores, and start with a letter or an underscore. Spaces are not allowed. Names cannot start with GITHUB_, regardless of case."

var (
	secretNamePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	reservedPrefix    = regexp.MustCompile(`(?i)^GITHUB_`)
)

const refusedMessage = "GitHub refused this request."

type credentials struct {
	AccessToken         string `json:"accessToken"`
	PersonalAccessToken string `json:"personalAccessToken"`
	InstanceType        string `json:"instanceType"`
	Host                string `json:"host"`
	InstallationID      string `json:"installationId"`
}

func (c credentials) isServer() bool { return c.InstanceType == "server" }

func readCredentials(conn provider.Connection) credentials {
	var c credentials
	_ = json.Unmarshal(conn.Credentials, &c)
	return c
}

func checkConfig(ctx context.Context, raw json.RawMessage, reveal func(context.Context) (provider.Connection, error)) error {
	var c config
	if err := json.Unmarshal(raw, &c); err != nil {
		return err
	}
	if c.secretType() != secretTypeCodespaces {
		return nil
	}
	conn, err := reveal(ctx)
	if err != nil {
		return err
	}
	if readCredentials(conn).isServer() {
		return errutil.BadRequest(codespacesOnServerMessage)
	}
	return nil
}

func secretsBasePath(c *config) (string, error) {
	def := secretTypeDefinitions[c.secretType()]
	switch c.Scope {
	case scopeOrganization:
		return fmt.Sprintf("/orgs/%s/%s/secrets", url.PathEscape(c.Org), def.pathSegment), nil
	case scopeRepository:
		return fmt.Sprintf("/repos/%s/%s/%s/secrets", url.PathEscape(c.Owner), url.PathEscape(c.Repo), def.pathSegment), nil
	case scopeRepositoryEnvironment:
		if c.secretType() != secretTypeActions {
			return "", &provider.Error{Permanent: true, Message: fmt.Sprintf(
				"GitHub %s secrets cannot be synced to a repository environment. Use the Repository or Organization scope instead.", def.name)}
		}
		return fmt.Sprintf("/repos/%s/%s/environments/%s/secrets", url.PathEscape(c.Owner), url.PathEscape(c.Repo), url.PathEscape(c.Env)), nil
	default:
		return "", &provider.Error{Permanent: true, Message: fmt.Sprintf("Unsupported GitHub Sync scope %s", c.Scope)}
	}
}

func describeTarget(c *config) (target, missing string) {
	switch c.Scope {
	case scopeOrganization:
		return fmt.Sprintf("organization '%s'", c.Org), "the organization exists"
	case scopeRepositoryEnvironment:
		return fmt.Sprintf("environment '%s' in repository '%s/%s'", c.Env, c.Owner, c.Repo), "the repository and environment exist"
	default:
		return fmt.Sprintf("repository '%s/%s'", c.Owner, c.Repo), "the repository exists"
	}
}

func requiredPermission(c *config) string {
	def := secretTypeDefinitions[c.secretType()]
	switch c.Scope {
	case scopeRepositoryEnvironment:
		return fmt.Sprintf("the '%s' and 'Environments' permissions", def.repoPerm)
	case scopeOrganization:
		return fmt.Sprintf("the '%s' permission", def.orgPerm)
	default:
		return fmt.Sprintf("the '%s' permission", def.repoPerm)
	}
}

func responseMessage(apiErr *provider.APIError) string {
	if body, ok := apiErr.Body.(map[string]any); ok {
		if m, ok := body["message"].(string); ok && strings.TrimSpace(m) != "" {
			return strings.TrimSpace(m)
		}
	}
	return refusedMessage
}

func isRateLimited(apiErr *provider.APIError) bool {
	if apiErr.Header.Get("X-Ratelimit-Remaining") == "0" || apiErr.Header.Get("Retry-After") != "" {
		return true
	}
	if body, ok := apiErr.Body.(map[string]any); ok {
		if m, ok := body["message"].(string); ok {
			return strings.Contains(strings.ToLower(m), "rate limit")
		}
	}
	return false
}

var sentenceEnd = regexp.MustCompile(`[.!?]$`)

func joinSentences(lead, rest string) string {
	if sentenceEnd.MatchString(lead) {
		return lead + " " + rest
	}
	return lead + ". " + rest
}

func installationLinks(host, installationID, accountLogin string) string {
	if host == "" {
		host = "github.com"
	}
	id := url.PathEscape(installationID)
	return fmt.Sprintf("https://%s/settings/installations/%s (personal) or https://%s/organizations/%s/settings/installations/%s (organization)",
		host, id, host, url.PathEscape(accountLogin), id)
}

// toSecretsError turns a 403 or 404 from the secrets API into a message naming what to fix. Rate
// limits and other failures pass through unchanged so the queue retries them.
func toSecretsError(err error, c *config, conn provider.Connection) error {
	var apiErr *provider.APIError
	if !errors.As(err, &apiErr) || (apiErr.Status != 403 && apiErr.Status != 404) {
		return err
	}
	if apiErr.Status == 403 && isRateLimited(apiErr) {
		return err
	}
	if apiErr.Status == 404 {
		target, missing := describeTarget(c)
		return &provider.Error{Err: err, Permanent: true, Message: fmt.Sprintf(
			"GitHub could not find the %s secrets for %s. Check that %s and that the GitHub connection has the permissions to access it.",
			secretTypeDefinitions[c.secretType()].name, target, missing)}
	}
	message := joinSentences(responseMessage(apiErr), "Grant read and write access to "+requiredPermission(c)+".")
	if conn.Method == "github-app" {
		creds := readCredentials(conn)
		login := c.Owner
		if c.isOrganization() {
			login = c.Org
		}
		message += " GitHub App installation: " + installationLinks(creds.Host, creds.InstallationID, login)
	}
	return &provider.Error{Err: err, Permanent: true, Message: message}
}

type destination struct{}

// session is one sync run's view of GitHub: the API base, the token and the secrets path.
type session struct {
	deps     *provider.Deps
	http     *http.Client
	config   *config
	conn     provider.Connection
	apiBase  string
	token    string
	basePath string
}

func open(ctx context.Context, deps *provider.Deps, s *provider.Sync) (*session, error) {
	var c config
	if err := json.Unmarshal(s.DestinationConfig, &c); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid GitHub sync destination config", Err: err}
	}
	creds := readCredentials(s.Connection)
	if c.secretType() == secretTypeCodespaces && creds.isServer() {
		return nil, &provider.Error{Permanent: true, Message: codespacesOnServerMessage}
	}
	basePath, err := secretsBasePath(&c)
	if err != nil {
		return nil, err
	}
	sess := &session{deps: deps, config: &c, conn: s.Connection, basePath: basePath}
	switch s.Connection.Method {
	case "oauth", "pat":
		sess.token = creds.AccessToken
		if s.Connection.Method == "pat" {
			sess.token = creds.PersonalAccessToken
		}
		sess.apiBase = "https://api.github.com"
		if creds.isServer() {
			sess.apiBase = "https://" + creds.Host + "/api/v3"
		}
	default:
		sess.apiBase, sess.token, err = deps.GitHubAppToken(ctx, s.Connection)
		if err != nil {
			return nil, err
		}
	}
	if sess.http, err = deps.ClientFor(ctx, s.Connection, sess.apiBase); err != nil {
		return nil, err
	}
	return sess, nil
}

func (s *session) request(ctx context.Context, method, path string, body, out any) error {
	_, err := provider.Do(ctx, s.http, provider.Request{
		Method: method,
		URL:    s.apiBase + s.basePath + path,
		Header: http.Header{
			"Accept":               {"application/vnd.github+json"},
			"Authorization":        {"Bearer " + s.token},
			"X-GitHub-Api-Version": {"2022-11-28"},
		},
		Body: body,
	}, out)
	if err != nil {
		return toSecretsError(err, s.config, s.conn)
	}
	return nil
}

var nextLink = regexp.MustCompile(`<([^>]+)>;\s*rel="next"`)

func (s *session) listSecretNames(ctx context.Context) ([]string, error) {
	var names []string
	next := s.apiBase + s.basePath + "?per_page=100"
	for next != "" {
		var page struct {
			Secrets []struct {
				Name string `json:"name"`
			} `json:"secrets"`
		}
		res, err := provider.Do(ctx, s.http, provider.Request{
			Method: http.MethodGet,
			URL:    next,
			Header: http.Header{
				"Accept":               {"application/vnd.github+json"},
				"Authorization":        {"Bearer " + s.token},
				"X-GitHub-Api-Version": {"2022-11-28"},
			},
		}, &page)
		if err != nil {
			return nil, toSecretsError(err, s.config, s.conn)
		}
		for _, secret := range page.Secrets {
			names = append(names, secret.Name)
		}
		next = ""
		if m := nextLink.FindStringSubmatch(res.Header.Get("Link")); m != nil {
			next = m[1]
		}
	}
	return names, nil
}

func (s *session) deleteSecret(ctx context.Context, name string) error {
	err := s.request(ctx, http.MethodDelete, "/"+url.PathEscape(name), nil, nil)
	// The secret was removed on GitHub after it was listed, which is the state this delete wanted.
	if provider.StatusOf(err) == http.StatusNotFound {
		return nil
	}
	return err
}

func upperKeys(m provider.SecretMap) provider.SecretMap {
	out := make(provider.SecretMap, len(m))
	for k, v := range m {
		out[strings.ToUpper(k)] = v
	}
	return out
}

func assertSecretNames(names []string) error {
	var invalid []string
	for _, name := range names {
		if !secretNamePattern.MatchString(name) || reservedPrefix.MatchString(name) {
			invalid = append(invalid, fmt.Sprintf("%q", name))
		}
	}
	if len(invalid) == 0 {
		return nil
	}
	return &provider.Error{SecretKey: strings.Trim(invalid[0], `"`), Permanent: true,
		Message: secretNameRule + " Rename the secrets that failed this check: " + strings.Join(invalid, ", ") + "."}
}

func sealValue(publicKey, value string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(publicKey)
	if err != nil || len(raw) != 32 {
		return "", fmt.Errorf("github public key is not a 32-byte base64 key")
	}
	var key [32]byte
	copy(key[:], raw)
	sealed, err := box.SealAnonymous(nil, []byte(value), &key, rand.Reader)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(sealed), nil
}

func formatCount(n int) string {
	s := fmt.Sprint(n)
	for i := len(s) - 3; i > 0; i -= 3 {
		s = s[:i] + "," + s[i:]
	}
	return s
}

func (destination) Sync(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	flat, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	secrets := upperKeys(flat)
	names := provider.SortedKeys(secrets)
	if err := assertSecretNames(names); err != nil {
		return err
	}

	var c config
	_ = json.Unmarshal(s.DestinationConfig, &c)
	def := secretTypeDefinitions[c.secretType()]
	level, limit := "repository", def.repoLimit
	if c.isOrganization() {
		level, limit = "organization", def.orgLimit
	}
	if len(secrets) > limit {
		return &provider.Error{Permanent: true, Message: fmt.Sprintf(
			"GitHub does not support storing more than %s %s secrets at the %s level.", formatCount(limit), def.name, level)}
	}

	sess, err := open(ctx, deps, s)
	if err != nil {
		return err
	}
	existing, err := sess.listSecretNames(ctx)
	if err != nil {
		return err
	}
	var publicKey struct {
		KeyID string `json:"key_id"`
		Key   string `json:"key"`
	}
	if err := sess.request(ctx, http.MethodGet, "/public-key", nil, &publicKey); err != nil {
		return err
	}

	for _, name := range names {
		sealed, err := sealValue(publicKey.Key, secrets[name].Value)
		if err != nil {
			return &provider.Error{SecretKey: name, Err: err}
		}
		body := map[string]any{"secret_name": name, "encrypted_value": sealed, "key_id": publicKey.KeyID}
		if c.isOrganization() {
			body["visibility"] = c.Visibility
			if c.Visibility == visibilitySelected {
				body["selected_repository_ids"] = c.SelectedRepositoryIDs
			}
		}
		if err := sess.request(ctx, http.MethodPut, "/"+url.PathEscape(name), body, nil); err != nil {
			var syncErr *provider.Error
			if errors.As(err, &syncErr) {
				return err
			}
			return &provider.Error{SecretKey: name, Err: err}
		}
	}

	if s.Options.DisableSecretDeletion {
		return nil
	}
	for _, name := range existing {
		if !provider.MatchesSchema(name, s.Environment, s.Options.KeySchema) {
			continue
		}
		if _, keep := secrets[name]; !keep {
			if err := sess.deleteSecret(ctx, name); err != nil {
				return err
			}
		}
	}
	return nil
}

func (destination) Get(context.Context, *provider.Deps, *provider.Sync) (provider.SecretMap, error) {
	return nil, provider.NoImport(provider.GitHub)
}

func (destination) Remove(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	flat, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	secrets := upperKeys(flat)
	sess, err := open(ctx, deps, s)
	if err != nil {
		return err
	}
	existing, err := sess.listSecretNames(ctx)
	if err != nil {
		return err
	}
	for _, name := range existing {
		if _, synced := secrets[name]; synced {
			if err := sess.deleteSecret(ctx, name); err != nil {
				return err
			}
		}
	}
	return nil
}
