package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const rundeckAPIVersion = "58"

type rundeckCredentials struct {
	InstanceURL string `json:"instanceUrl"`
	APIToken    string `json:"apiToken"`
}

type RundeckProject struct {
	Name string `json:"name"`
}

// ListRundeckProjects reads as no projects when Rundeck refuses or fails.
func (l *Lookups) ListRundeckProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]RundeckProject, error) {
	var credentials rundeckCredentials
	if _, err := l.connect(ctx, actor, models.AppRundeck, connectionID, &credentials); err != nil {
		return nil, err
	}
	projects := []RundeckProject{}
	err := l.doJSON(ctx, httpCall{
		URL:     trimTrailingSlash(credentials.InstanceURL) + "/api/" + rundeckAPIVersion + "/projects",
		Headers: map[string]string{"X-Rundeck-Auth-Token": credentials.APIToken},
	}, &projects)
	if err != nil || projects == nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Rundeck", "error", err)
		return []RundeckProject{}, nil
	}
	return projects, nil
}
