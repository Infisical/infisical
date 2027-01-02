package gitlab

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	provider        = models.ProviderGitLab
	oauth           = "oauth"
	accessToken     = "access-token"
	clientIDEnv     = "INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID"
	clientSecretEnv = "INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET"
)

func init() {
	instanceURL := credschema.Field{Name: "instanceUrl", Trim: true, URL: true, URLMsg: "Invalid Instance URL", Optional: true}
	access := credschema.Object{Fields: []credschema.Field{
		{Name: "accessToken", Trim: true, Min: 1, MinMsg: "Access Token required"}, instanceURL,
		{Name: "accessTokenType", Enum: []string{"project", "personal", "group"}},
	}}
	code := credschema.Object{Fields: []credschema.Field{{Name: "code", Trim: true, Min: 1, MinMsg: "OAuth code required"}, instanceURL}}
	refresh := credschema.Object{Fields: []credschema.Field{{Name: "refreshToken", Trim: true, Min: 1, MinMsg: "Refresh token required"}, instanceURL}}
	registry.Register(registry.Definition{
		App: provider, Methods: []registry.Method{
			{Method: oauth, Name: "OAuth", Sanitized: []string{"instanceUrl"}, Credentials: code},
			{Method: accessToken, Name: "Access Token", Sanitized: []string{"instanceUrl", "accessTokenType"}, Credentials: access},
		},
		UpdateCredentials: []credschema.Object{access, refresh, code},
		OptionExtras: func(env registry.Env) map[string]any {
			if id := env[clientIDEnv]; id != "" {
				return map[string]any{"oauthClientId": id}
			}
			return nil
		},
		Validate: validate, Routes: registerLookups,
	})
}

type client struct {
	base    string
	headers http.Header
}

func instance(credentials models.Credentials) string {
	if base, _ := credentials["instanceUrl"].(string); base != "" {
		return strings.TrimRight(base, "/")
	}
	return "https://gitlab.com"
}

func newClient(method string, credentials models.Credentials) client {
	token, _ := credentials["accessToken"].(string)
	headers := http.Header{"Accept": {"application/json"}}
	if method == oauth {
		headers.Set("Authorization", "Bearer "+token)
	} else {
		headers.Set("Private-Token", token)
	}
	return client{base: instance(credentials), headers: headers}
}

type tokenResponse struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	RefreshToken string `json:"refresh_token"`
	ExpiresIn    int64  `json:"expires_in"`
	CreatedAt    int64  `json:"created_at"`
}

func exchange(ctx context.Context, deps *registry.Deps, credentials models.Credentials, form url.Values, margin time.Duration, prefix, fallback string) (models.Credentials, error) {
	env, err := deps.Env(ctx)
	if err != nil {
		return nil, err
	}
	if deps.Cloud || deps.SiteURL == "" || env[clientIDEnv] == "" || env[clientSecretEnv] == "" {
		return nil, errutil.InternalServer("GitLab environment variables have not been configured")
	}
	form.Set("client_id", env[clientIDEnv])
	form.Set("client_secret", env[clientSecretEnv])
	form.Set("redirect_uri", deps.SiteURL+"/organization/app-connections/gitlab/oauth/callback")
	headers := http.Header{"Content-Type": {"application/x-www-form-urlencoded"}, "Accept": {"application/json"}}
	var token tokenResponse
	_, err = registry.REST(ctx, deps, http.MethodPost, instance(credentials)+"/oauth/token", headers, strings.NewReader(form.Encode()), &token)
	if err != nil {
		return nil, registry.RESTError(err, prefix, fallback)
	}
	if token.AccessToken == "" {
		return nil, errutil.BadRequest("%s", fallback)
	}
	result := models.Credentials{
		"accessToken": token.AccessToken, "refreshToken": token.RefreshToken, "tokenType": token.TokenType,
		"expiresAt": time.Now().UTC().Add(time.Duration(token.ExpiresIn)*time.Second - margin),
		"createdAt": time.Unix(token.CreatedAt, 0).UTC(),
	}
	if base, ok := credentials["instanceUrl"]; ok {
		result["instanceUrl"] = base
	}
	return result, nil
}

func validate(ctx context.Context, deps *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	credentials := in.Credentials
	switch in.Method {
	case oauth:
		code, _ := credentials["code"].(string)
		if code == "" {
			return nil, errutil.BadRequest("Invalid credentials for the selected connection method")
		}
		var err error
		credentials, err = exchange(ctx, deps, credentials, url.Values{"grant_type": {"authorization_code"}, "code": {code}}, time.Minute, "Failed to exchange OAuth code", "Unable to exchange OAuth code")
		if err != nil {
			return nil, err
		}
	case accessToken:
		if token, _ := credentials["accessToken"].(string); token == "" {
			return nil, errutil.BadRequest("Invalid credentials for the selected connection method")
		}
	default:
		return nil, errutil.BadRequest("Invalid credentials for the selected connection method")
	}
	c := newClient(in.Method, credentials)
	if _, err := c.get(ctx, deps, "/user", nil, nil); err != nil {
		if status := registry.ResponseStatus(err); status != 0 {
			return nil, errutil.BadRequest("Failed to validate credentials: %s", http.StatusText(status))
		}
		return nil, registry.RESTError(err, "Failed to validate credentials", "Failed to validate credentials: verify credentials")
	}
	return credentials, nil
}

func (c client) get(ctx context.Context, deps *registry.Deps, path string, q url.Values, result any) (http.Header, error) {
	endpoint := c.base + "/api/v4" + path
	if len(q) > 0 {
		endpoint += "?" + q.Encode()
	}
	return registry.REST(ctx, deps, http.MethodGet, endpoint, c.headers, nil, result)
}

// RefreshCredentials exchanges an OAuth connection's refresh token for new credentials.
func RefreshCredentials(ctx context.Context, deps *registry.Deps, credentials models.Credentials) (models.Credentials, error) {
	refresh, _ := credentials["refreshToken"].(string)
	return exchange(ctx, deps, credentials, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refresh}}, 10*time.Minute, "Failed to refresh GitLab token", "Unable to refresh GitLab token")
}

func authenticatedClient(ctx context.Context, deps *registry.RouteDeps, connection *models.Revealed) (client, error) {
	credentials := connection.Credentials
	if connection.Method == oauth {
		refresh, _ := credentials["refreshToken"].(string)
		expiry, _ := credentials["expiresAt"].(string)
		if expires, err := time.Parse(time.RFC3339Nano, expiry); refresh != "" && err == nil && expires.Before(time.Now()) {
			updated, err := RefreshCredentials(ctx, deps.Deps, credentials)
			if err != nil {
				return client{}, err
			}
			if err = deps.SaveRefreshedCredentials(ctx, connection.ID, updated, connection.CredentialsHash); err != nil {
				return client{}, errutil.BadRequest("Unable to refresh GitLab token").WithErr(err)
			}
			credentials = updated
		}
	}
	return newClient(connection.Method, credentials), nil
}
