package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const humanitecAPIURL = "https://api.humanitec.io"

type humanitecCredentials struct {
	APIToken string `json:"apiToken"`
}

type HumanitecEnv struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type HumanitecApp struct {
	ID   string         `json:"id"`
	Name string         `json:"name"`
	Envs []HumanitecEnv `json:"envs"`
}

type HumanitecOrg struct {
	ID   string
	Name string
	Apps []HumanitecApp
}

// ListHumanitecOrganizations returns every organization with its apps. A provider failure reads as
// no organizations.
func (l *Lookups) ListHumanitecOrganizations(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]HumanitecOrg, error) {
	var credentials humanitecCredentials
	if _, err := l.connect(ctx, actor, models.AppHumanitec, connectionID, &credentials); err != nil {
		return nil, err
	}
	orgs, err := l.humanitecOrganizations(ctx, credentials)
	if err != nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Humanitec", "error", err)
		return []HumanitecOrg{}, nil
	}
	return orgs, nil
}

func (l *Lookups) humanitecOrganizations(ctx context.Context, credentials humanitecCredentials) ([]HumanitecOrg, error) {
	var listed []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if err := l.doJSON(ctx, httpCall{URL: humanitecAPIURL + "/orgs", Headers: bearer(credentials.APIToken)}, &listed); err != nil {
		return nil, err
	}
	orgs := make([]HumanitecOrg, 0, len(listed))
	for _, org := range listed {
		var apps []HumanitecApp
		if err := l.doJSON(ctx, httpCall{URL: humanitecAPIURL + "/orgs/" + org.ID + "/apps", Headers: bearer(credentials.APIToken)}, &apps); err != nil {
			return nil, err
		}
		if apps == nil {
			apps = []HumanitecApp{}
		}
		orgs = append(orgs, HumanitecOrg{ID: org.ID, Name: org.Name, Apps: apps})
	}
	return orgs, nil
}
