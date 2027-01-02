package registry

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type ConvertedGitHubApp struct {
	ID           int64  `json:"id"`
	Slug         string `json:"slug"`
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret"`
	PrivateKey   string `json:"pem"`
	HTMLURL      string `json:"html_url"`
	Owner        *struct {
		Login *string `json:"login"`
	} `json:"owner"`
}

type GitHubAppClient struct {
	http  *http.Client
	cloud bool
}

func NewGitHubAppClient(client *http.Client, cloud bool) *GitHubAppClient {
	return &GitHubAppClient{http: client, cloud: cloud}
}

func (c *GitHubAppClient) Exchange(ctx context.Context, state *models.GitHubManifestRecord, code string) (*ConvertedGitHubApp, error) {
	if state.GatewayID != nil || state.GatewayPoolID != nil {
		return nil, errutil.NotImplemented("GitHub App manifest conversion through a gateway is not available in this build yet")
	}
	exchangeError := errutil.BadRequest("Failed to exchange GitHub App manifest code. The code may be expired or invalid. Please try registering the GitHub App again.")
	base, err := GitHubAPIBase(state.GitHubHost, state.InstanceType)
	if err != nil {
		return nil, exchangeError
	}
	app := &ConvertedGitHubApp{}
	path := base + "/app-manifests/" + githubPathSegment(code) + "/conversions"
	if err := c.request(ctx, http.MethodPost, path, "", app); err != nil || app.ID == 0 || app.Slug == "" ||
		app.ClientID == "" || app.ClientSecret == "" || app.PrivateKey == "" {
		return nil, exchangeError
	}
	return app, nil
}

type GitHubUninstall struct {
	AppID, PrivateKey, Host string
	InstanceType            models.GitHubInstanceType
}

type GitHubAppCredentials struct {
	AppID, Slug, ClientID, ClientSecret, PrivateKey string
	Host                                            *string
	InstanceType                                    models.GitHubInstanceType
}

func (c *GitHubAppClient) Uninstall(ctx context.Context, app *GitHubUninstall) error {
	if err := AssertGitHubHostAllowed(app.Host, c.cloud); err != nil {
		return err
	}
	base, err := GitHubAPIBase(app.Host, app.InstanceType)
	if err != nil {
		return err
	}
	token, err := signGitHubAppJWT(app.AppID, app.PrivateKey)
	if err != nil {
		return err
	}
	const perPage = 100
	var ids []int64
	for page := 1; ; page++ {
		var installations []struct {
			ID int64 `json:"id"`
		}
		if err := c.request(ctx, http.MethodGet, base+"/app/installations?per_page=100&page="+strconv.Itoa(page), token, &installations); err != nil {
			return err
		}
		for _, installation := range installations {
			ids = append(ids, installation.ID)
		}
		if len(installations) < perPage {
			break
		}
	}
	var firstErr error
	for _, id := range ids {
		if err := c.request(ctx, http.MethodDelete, base+"/app/installations/"+strconv.FormatInt(id, 10), token, nil); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func GitHubAPIBase(host string, instance models.GitHubInstanceType) (string, error) {
	if host == "" {
		host = "github.com"
	}
	u, err := url.Parse("https://" + host)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", errutil.BadRequest("Invalid GitHub host")
	}
	if instance == models.GitHubServer {
		return "https://" + u.Host + "/api/v3", nil
	}
	return "https://api." + u.Host, nil
}

func signGitHubAppJWT(appID, privateKey string) (string, error) {
	lines := strings.Split(privateKey, "\n")
	for i := range lines {
		lines[i] = strings.TrimSpace(lines[i])
	}
	key, err := jwt.ParseRSAPrivateKeyFromPEM([]byte(strings.Join(lines, "\n")))
	if err != nil {
		return "", fmt.Errorf("invalid GitHub App signing key: %w", err)
	}
	now := time.Now()
	return jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.RegisteredClaims{
		Issuer: appID, IssuedAt: jwt.NewNumericDate(now.Add(-time.Minute)), ExpiresAt: jwt.NewNumericDate(now.Add(5 * time.Minute)),
	}).SignedString(key)
}

func (c *GitHubAppClient) InstallationToken(ctx context.Context, app *GitHubAppCredentials, instance models.GitHubInstanceType, installationID string) (base, accessToken string, err error) {
	host := ""
	if app.Host != nil {
		host = *app.Host
	}
	if err := AssertGitHubHostAllowed(host, c.cloud); err != nil {
		return "", "", err
	}
	base, err = GitHubAPIBase(host, instance)
	if err != nil {
		return "", "", err
	}
	token, err := signGitHubAppJWT(app.AppID, app.PrivateKey)
	if err != nil {
		return "", "", err
	}
	var result struct{ Token string }
	if err := c.request(ctx, http.MethodPost, base+"/app/installations/"+githubPathSegment(installationID)+"/access_tokens", token, &result); err != nil {
		return "", "", err
	}
	if result.Token == "" {
		return "", "", errutil.BadRequest("GitHub did not return an installation access token")
	}
	return base, result.Token, nil
}

func (c *GitHubAppClient) request(ctx context.Context, method, endpoint, token string, response any) error {
	var body io.Reader
	if method == http.MethodPost {
		body = strings.NewReader("{}")
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return fmt.Errorf("build GitHub API request")
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("send GitHub API request")
	}
	defer res.Body.Close() //nolint:errcheck // GitHub requests do not use the response on close
	if method == http.MethodDelete && res.StatusCode == http.StatusNotFound {
		return nil
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("GitHub API returned status %d", res.StatusCode)
	}
	if response != nil {
		if err := json.NewDecoder(res.Body).Decode(response); err != nil {
			return fmt.Errorf("decode GitHub API response")
		}
	}
	return nil
}
