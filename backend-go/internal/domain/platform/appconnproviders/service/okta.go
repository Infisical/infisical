package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

type oktaCredentials struct {
	InstanceURL string `json:"instanceUrl"`
	APIToken    string `json:"apiToken"`
}

type OktaApp struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Name   string `json:"name"`
	Status string `json:"status"`
}

// ListOktaApps returns the active OIDC client apps. An Okta failure is not masked as an empty list.
func (l *Lookups) ListOktaApps(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]OktaApp, error) {
	var credentials oktaCredentials
	if _, err := l.connect(ctx, actor, models.AppOkta, connectionID, &credentials); err != nil {
		return nil, err
	}
	var listed []OktaApp
	err := l.doJSON(ctx, httpCall{
		URL:     trimTrailingSlash(credentials.InstanceURL) + "/api/v1/apps",
		Headers: map[string]string{"Accept": "application/json", "Authorization": "SSWS " + credentials.APIToken},
	}, &listed)
	if err != nil {
		return nil, l.upstream("Okta", err)
	}
	apps := make([]OktaApp, 0, len(listed))
	for _, app := range listed {
		if app.Status == "ACTIVE" && app.Name == "oidc_client" {
			apps = append(apps, app)
		}
	}
	return apps, nil
}
