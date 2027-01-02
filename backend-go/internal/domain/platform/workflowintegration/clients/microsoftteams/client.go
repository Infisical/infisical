package microsoftteams

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

const graphOrigin = "https://graph.microsoft.com"
const graphScope = graphOrigin + "/.default"
const maxGraphPages = 50

type Credentials struct {
	AppID, ClientSecret, BotID string
}

func (c Credentials) Complete() bool { return c.AppID != "" && c.ClientSecret != "" && c.BotID != "" }

type Client struct {
	http   *http.Client
	logger *slog.Logger
	now    func() time.Time
}

func New(policy egress.Policy, logger *slog.Logger) *Client {
	client := policy.HTTPClient(30 * time.Second)
	client.CheckRedirect = func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }
	return &Client{http: client, logger: logger, now: time.Now}
}

type httpError struct{ status int }

func (e *httpError) Error() string { return fmt.Sprintf("Microsoft API returned HTTP %d", e.status) }

type requestError struct{ cause error }

func (e *requestError) Error() string { return e.cause.Error() }
func (e *requestError) Unwrap() error { return e.cause }

func (c *Client) request(ctx context.Context, method, endpoint, token, contentType string, body io.Reader, response any) error {
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return err
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return &requestError{cause: err}
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		if result, ok := response.(*tokenResponse); ok {
			_ = json.NewDecoder(res.Body).Decode(result)
		}
		return &httpError{status: res.StatusCode}
	}
	if response != nil {
		return json.NewDecoder(res.Body).Decode(response)
	}
	return nil
}

type tokenResponse struct {
	AccessToken      string `json:"access_token"`
	ExpiresIn        int64  `json:"expires_in"`
	ErrorDescription string `json:"error_description"`
}

func (c *Client) token(ctx context.Context, tenant string, form url.Values) (tokenResponse, error) {
	var result tokenResponse
	err := c.request(ctx, http.MethodPost, "https://login.microsoftonline.com/"+url.PathEscape(tenant)+"/oauth2/v2.0/token",
		"", "application/x-www-form-urlencoded", strings.NewReader(form.Encode()), &result)
	return result, err
}

type TenantConsent struct {
	Verified         bool
	Reason           string
	Token            string
	IssuedByTenantID string
}

func checkTenantOfTokens(tenant, application, authorization string) TenantConsent {
	switch {
	case tenant != application:
		return TenantConsent{Reason: "tenant-mismatch", Token: "application", IssuedByTenantID: application}
	case tenant != authorization:
		return TenantConsent{Reason: "tenant-mismatch", Token: "authorization", IssuedByTenantID: authorization}
	default:
		return TenantConsent{Verified: true}
	}
}

func tokenForm(credentials Credentials, scope, grant string) url.Values {
	return url.Values{"client_id": {credentials.AppID}, "client_secret": {credentials.ClientSecret}, "scope": {scope}, "grant_type": {grant}}
}

func (c *Client) VerifyTenantConsent(ctx context.Context, credentials Credentials, tenant, code, redirect string) (TenantConsent, error) {
	form := tokenForm(credentials, graphScope, "client_credentials")
	form.Set("redirect_uri", redirect)
	authorization := maps.Clone(form)
	authorization.Set("grant_type", "authorization_code")
	authorization.Set("code", code)
	var tenants [2]string
	for i, params := range []url.Values{form, authorization} {
		res, err := c.token(ctx, tenant, params)
		if err != nil {
			if strings.Contains(res.ErrorDescription, "AADSTS65001") {
				return TenantConsent{Reason: "consent-required"}, nil
			}
			return TenantConsent{}, consentError(err)
		}
		// These tokens are received directly from Entra's authenticated token endpoint.
		var claims jwt.MapClaims
		_, _, err = jwt.NewParser().ParseUnverified(res.AccessToken, &claims)
		if err != nil {
			return TenantConsent{}, consentError(err)
		}
		tenants[i], _ = claims["tid"].(string)
	}
	return checkTenantOfTokens(tenant, tenants[0], tenants[1]), nil
}

func consentError(err error) error {
	return errutil.InternalServer("Could not verify the Microsoft Teams tenant with Microsoft. Try again in a few minutes.").WithErr(err)
}

type IssuedToken struct {
	AccessToken string
	ExpiresAt   time.Time
}

func (c *Client) IssueToken(ctx context.Context, credentials Credentials, tenant string, kind models.MicrosoftTeamsTokenKind) (IssuedToken, error) {
	scope := graphScope
	if kind == models.MicrosoftTeamsTokenBotFramework {
		tenant, scope = "botframework.com", "https://api.botframework.com/.default"
	}
	res, err := c.token(ctx, tenant, tokenForm(credentials, scope, "client_credentials"))
	if err != nil || res.AccessToken == "" {
		c.logger.WarnContext(ctx, "Microsoft did not issue a Teams access token")
		return IssuedToken{}, errutil.InternalServer("Microsoft did not issue an access token for the Microsoft Teams integration.")
	}
	return IssuedToken{AccessToken: res.AccessToken, ExpiresAt: c.now().Add(time.Duration(res.ExpiresIn) * time.Second)}, nil
}

type graphItem struct {
	ID          string `json:"id"`
	ExternalID  string `json:"externalId"`
	DisplayName string `json:"displayName"`
	Definition  struct {
		TeamsAppID string `json:"teamsAppId"`
	} `json:"teamsAppDefinition"`
}

func (c *Client) graphPages(ctx context.Context, path, token string, done func(graphItem) bool) ([]graphItem, error) {
	next := graphOrigin + path
	items := make([]graphItem, 0)
	for page := 0; next != "" && page < maxGraphPages; page++ {
		u, err := url.Parse(next)
		if err != nil || u.Scheme != "https" || !strings.EqualFold(u.Hostname(), "graph.microsoft.com") || (u.Port() != "" && u.Port() != "443") || u.User != nil {
			return nil, errutil.InternalServer("Microsoft Graph returned a next page link outside graph.microsoft.com.")
		}
		var result struct {
			Items []graphItem `json:"value"`
			Next  string      `json:"@odata.nextLink"`
		}
		if err := c.request(ctx, http.MethodGet, next, token, "", nil, &result); err != nil {
			return nil, err
		}
		items = append(items, result.Items...)
		if done != nil && slices.ContainsFunc(result.Items, done) {
			return items, nil
		}
		next = result.Next
	}
	if next != "" {
		c.logger.WarnContext(ctx, "Microsoft Graph listing reached page limit", "pages", maxGraphPages)
	}
	return items, nil
}

func (c *Client) FindInstalledApp(ctx context.Context, graphToken, botID string) string {
	matches := func(item graphItem) bool { return item.ExternalID == botID }
	apps, err := c.graphPages(ctx, "/v1.0/appCatalogs/teamsApps", graphToken, matches)
	if err != nil {
		c.logger.WarnContext(ctx, "Unable to list the Microsoft Teams app catalog")
		return ""
	}
	if i := slices.IndexFunc(apps, matches); i >= 0 {
		return apps[i].ID
	}
	return ""
}

type Team struct {
	ID       string    `json:"teamId"`
	Name     string    `json:"teamName"`
	Channels []Channel `json:"channels"`
}

type Channel struct {
	ID   string `json:"channelId"`
	Name string `json:"channelName"`
}

func (c *Client) ListTeamsWithChannels(ctx context.Context, graphToken, internalAppID string) ([]Team, error) {
	teams, err := c.graphPages(ctx, "/v1.0/teams", graphToken, nil)
	if err != nil {
		return nil, listTeamsError(err)
	}
	result := make([]Team, 0, len(teams))
	matches := func(item graphItem) bool { return item.Definition.TeamsAppID == internalAppID }
	for _, team := range teams {
		path := "/v1.0/teams/" + url.PathEscape(team.ID)
		apps, err := c.graphPages(ctx, path+"/installedApps?$expand=teamsAppDefinition", graphToken, matches)
		if err != nil || !slices.ContainsFunc(apps, matches) {
			continue
		}
		channels, err := c.graphPages(ctx, path+"/channels", graphToken, nil)
		if err != nil {
			return nil, listTeamsError(err)
		}
		out := Team{ID: team.ID, Name: team.DisplayName, Channels: make([]Channel, 0, len(channels))}
		for _, channel := range channels {
			out.Channels = append(out.Channels, Channel{ID: channel.ID, Name: channel.DisplayName})
		}
		result = append(result, out)
	}
	return result, nil
}

func listTeamsError(err error) error {
	return errutil.InternalServer("Could not list the teams and channels from Microsoft Teams. Try again in a few minutes.").WithErr(err)
}

func (c *Client) SendChannelCard(ctx context.Context, botToken, team, channel string, card map[string]any) *models.ChatPostRefusal {
	activity := map[string]any{
		"type":         "message",
		"attachments":  []map[string]any{{"contentType": "application/vnd.microsoft.card.adaptive", "content": card}},
		"conversation": map[string]any{"id": channel, "isGroup": true},
		"channelData":  map[string]any{"channel": map[string]string{"id": channel}, "team": map[string]string{"id": team}},
	}
	err := c.sendActivity(ctx, "https://smba.trafficmanager.net/amer", botToken, channel, activity)
	return postRefusal(err)
}

func (c *Client) sendActivity(ctx context.Context, origin, token, conversation string, activity map[string]any) error {
	body, err := json.Marshal(activity)
	if err != nil {
		return err
	}
	endpoint := strings.TrimRight(origin, "/") + "/v3/conversations/" + url.PathEscape(conversation) + "/activities"
	return c.request(ctx, http.MethodPost, endpoint, token, "application/json", bytes.NewReader(body), nil)
}

func postRefusal(err error) *models.ChatPostRefusal {
	if err == nil {
		return nil
	}
	refusal := &models.ChatPostRefusal{Failure: models.ChatPostOther}
	var status *httpError
	var network *requestError
	switch {
	case errors.As(err, &status):
		refusal.ProviderError = strconv.Itoa(status.status)
		switch status.status {
		case 401, 403:
			refusal.Failure = models.ChatPostAuthRejected
		case 404:
			refusal.Failure = models.ChatPostChannelNotFound
		case 429:
			refusal.Failure = models.ChatPostRateLimited
		}
	case errors.As(err, &network):
		refusal.Failure = models.ChatPostUnreachable
	}
	return refusal
}
