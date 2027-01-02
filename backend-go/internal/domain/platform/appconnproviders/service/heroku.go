package service

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const (
	herokuAPIURL   = "https://api.heroku.com"
	herokuTokenURL = "https://id.heroku.com/oauth/token"
	herokuOAuth    = "oauth"
)

type herokuCredentials struct {
	AuthToken    string     `json:"authToken"`
	RefreshToken string     `json:"refreshToken,omitempty"`
	ExpiresAt    *time.Time `json:"expiresAt,omitempty"`
}

type HerokuApp struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ListHerokuApps reads as no apps when Heroku refuses or fails. An expired OAuth token is refreshed
// and saved on the connection first.
func (l *Lookups) ListHerokuApps(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]HerokuApp, error) {
	var credentials herokuCredentials
	connection, err := l.connect(ctx, actor, models.AppHeroku, connectionID, &credentials)
	if err != nil {
		return nil, err
	}
	apps, err := l.herokuApps(ctx, connection, credentials)
	if err != nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Heroku for app "+connectionID.String(), "error", err)
		return []HerokuApp{}, nil
	}
	return apps, nil
}

func (l *Lookups) herokuApps(ctx context.Context, connection *models.Revealed, credentials herokuCredentials) ([]HerokuApp, error) {
	token := credentials.AuthToken
	if connection.Method == herokuOAuth && credentials.RefreshToken != "" && credentials.ExpiresAt != nil && credentials.ExpiresAt.Before(time.Now()) {
		refreshed, err := l.RefreshHerokuToken(ctx, connection.ID, credentials.RefreshToken)
		if err != nil {
			return nil, err
		}
		token = refreshed
	}
	var apps []HerokuApp
	headers := bearer(token)
	headers["Accept"] = "application/vnd.heroku+json; version=3"
	if err := l.doJSON(ctx, httpCall{URL: herokuAPIURL + "/apps", Headers: headers}, &apps); err != nil {
		return nil, err
	}
	if apps == nil {
		apps = []HerokuApp{}
	}
	return apps, nil
}

// RefreshHerokuToken exchanges a Heroku OAuth refresh token for an access token and saves it on the connection.
func (l *Lookups) RefreshHerokuToken(ctx context.Context, connectionID uuid.UUID, refreshToken string) (string, error) {
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {refreshToken},
		"client_secret": {l.deps.Settings.HerokuOAuthClientSecret},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, herokuTokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var granted struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	if err := l.send(req, &granted); err != nil {
		return "", err
	}
	// Saved without a compare-and-set, as the TS client does.
	expiresAt := time.Now().Add(time.Duration(granted.ExpiresIn)*time.Second - time.Minute)
	err = l.deps.Connector.SaveRefreshedCredentials(ctx, connectionID, herokuCredentials{
		RefreshToken: refreshToken,
		AuthToken:    granted.AccessToken,
		ExpiresAt:    &expiresAt,
	}, "")
	if err != nil {
		return "", err
	}
	return granted.AccessToken, nil
}
