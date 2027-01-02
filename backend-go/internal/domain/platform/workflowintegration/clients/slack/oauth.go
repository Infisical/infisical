package slack

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

type Credentials struct {
	ClientID      string
	ClientSecret  string
	SigningSecret string
}

type InstallOptions struct {
	Scopes      []string `json:"scopes"`
	Metadata    string   `json:"metadata"`
	RedirectURI string   `json:"redirectUri"`
}

type installState struct {
	Options InstallOptions `json:"installOptions"`
	Now     time.Time      `json:"now"`
	Random  int64          `json:"random"`
	jwt.RegisteredClaims
}

type Installation struct {
	IsEnterpriseInstall bool
	Metadata            string
	TeamID              string
	TeamName            string
	SlackUserID         string
	SlackAppID          string
	BotAccessToken      string
	SlackBotID          string
	SlackBotUserID      string
	BotScopes           []string
}

func (c *Client) GenerateInstallURL(credentials Credentials, options InstallOptions) (string, error) {
	random, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
	if err != nil {
		return "", fmt.Errorf("generate Slack OAuth state: %w", err)
	}
	now := c.now().UTC()
	state, err := jwt.NewWithClaims(jwt.SigningMethodHS256, installState{
		Options: options, Now: now, Random: random.Int64(), RegisteredClaims: jwt.RegisteredClaims{IssuedAt: jwt.NewNumericDate(now)},
	}).SignedString(c.stateSecret)
	if err != nil {
		return "", fmt.Errorf("sign Slack OAuth state: %w", err)
	}
	query := url.Values{
		"client_id":    {credentials.ClientID},
		"scope":        {strings.Join(options.Scopes, ",")},
		"redirect_uri": {options.RedirectURI},
		"state":        {state},
	}
	return "https://slack.com/oauth/v2/authorize?" + query.Encode(), nil
}

func (c *Client) ExchangeInstall(ctx context.Context, credentials Credentials, code, state string) (Installation, error) {
	if code == "" || state == "" {
		return Installation{}, errors.New("Slack OAuth callback did not include code and state")
	}
	var claims installState
	if _, err := jwt.ParseWithClaims(state, &claims, func(*jwt.Token) (any, error) { return c.stateSecret, nil },
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}), jwt.WithTimeFunc(c.now)); err != nil {
		return Installation{}, fmt.Errorf("verify Slack OAuth state: %w", err)
	}
	if claims.Now.IsZero() || c.now().Sub(claims.Now).Truncate(time.Second) > 10*time.Minute {
		return Installation{}, errors.New("Slack OAuth state expired")
	}
	var response struct {
		AppID               string  `json:"app_id"`
		IsEnterpriseInstall bool    `json:"is_enterprise_install"`
		Token               *string `json:"access_token"`
		Scope               *string `json:"scope"`
		BotUserID           *string `json:"bot_user_id"`
		Team                struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"team"`
		Enterprise struct {
			ID string `json:"id"`
		} `json:"enterprise"`
		User struct {
			ID string `json:"id"`
		} `json:"authed_user"`
	}
	form := url.Values{"code": {code}, "client_id": {credentials.ClientID}, "client_secret": {credentials.ClientSecret}, "redirect_uri": {claims.Options.RedirectURI}}
	if err := c.call(ctx, "oauth.v2.access", "", form, &response, nil); err != nil {
		return Installation{}, err
	}
	install := Installation{
		IsEnterpriseInstall: response.IsEnterpriseInstall && response.Enterprise.ID != "",
		Metadata:            claims.Options.Metadata, TeamID: response.Team.ID, TeamName: response.Team.Name,
		SlackUserID: response.User.ID, SlackAppID: response.AppID,
	}
	if response.Token != nil && response.Scope != nil && response.BotUserID != nil {
		var auth struct {
			BotID string `json:"bot_id"`
		}
		if err := c.call(ctx, "auth.test", *response.Token, nil, &auth, nil); err != nil {
			return Installation{}, err
		}
		install.BotAccessToken, install.SlackBotID, install.SlackBotUserID = *response.Token, auth.BotID, *response.BotUserID
		install.BotScopes = strings.Split(*response.Scope, ",")
	}
	return install, nil
}
