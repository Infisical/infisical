package service

import (
	"context"
	"net/url"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	salesforceAPIVersion = "v65.0"
	// Caps paging so a misbehaving Salesforce response cannot make the loop unbounded.
	salesforceOAuthAppsPageLimit = 10
)

type salesforceCredentials struct {
	InstanceURL    string `json:"instanceUrl"`
	ConsumerKey    string `json:"consumerKey"`
	ConsumerSecret string `json:"consumerSecret"`
}

type SalesforceOAuthApp struct {
	Identifier    string `json:"identifier"`
	DeveloperName string `json:"developerName"`
}

// ListSalesforceOAuthApps lists the org's connected apps. Salesforce failures are not masked.
func (l *Lookups) ListSalesforceOAuthApps(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]SalesforceOAuthApp, error) {
	var credentials salesforceCredentials
	if _, err := l.connect(ctx, actor, models.AppSalesforce, connectionID, &credentials); err != nil {
		return nil, err
	}
	instanceURL := credentials.InstanceURL
	if !strings.HasPrefix(instanceURL, "http") {
		instanceURL = "https://" + instanceURL
	}
	instanceURL = trimTrailingSlash(instanceURL)

	var granted struct {
		AccessToken string `json:"access_token"`
		TokenType   string `json:"token_type"`
	}
	form := url.Values{
		"grant_type":    {"client_credentials"},
		"client_id":     {credentials.ConsumerKey},
		"client_secret": {credentials.ConsumerSecret},
	}
	if err := l.postForm(ctx, instanceURL+"/services/oauth2/token", form, &granted); err != nil {
		return nil, l.upstream("Salesforce", err)
	}
	if granted.TokenType != "Bearer" {
		return nil, errutil.BadRequest("Unable to authenticate Salesforce connection: unexpected token type %q.", granted.TokenType)
	}

	apps := []SalesforceOAuthApp{}
	next := "/services/data/" + salesforceAPIVersion + "/apps/oauth/usage"
	for page := 0; page < salesforceOAuthAppsPageLimit && next != ""; page++ {
		if !strings.HasPrefix(next, "/") {
			return nil, errutil.BadRequest("Salesforce returned a link outside the connection's instance URL. Check that the instance URL points to your Salesforce org.")
		}
		var body struct {
			Apps        []SalesforceOAuthApp `json:"apps"`
			NextPageURL string               `json:"nextPageUrl"`
		}
		headers := bearer(granted.AccessToken)
		headers["Accept"] = "application/json"
		if err := l.doJSON(ctx, httpCall{URL: instanceURL + next, Headers: headers}, &body); err != nil {
			return nil, l.upstream("Salesforce", err)
		}
		apps = append(apps, body.Apps...)
		next = body.NextPageURL
	}
	return apps, nil
}
