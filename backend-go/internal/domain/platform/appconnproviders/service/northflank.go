package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const northflankAPIURL = "https://api.northflank.com"

type northflankCredentials struct {
	APIToken string `json:"apiToken"`
}

type NorthflankResource struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ListNorthflankProjects reads as no projects when Northflank refuses or fails.
func (l *Lookups) ListNorthflankProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]NorthflankResource, error) {
	var credentials northflankCredentials
	if _, err := l.connect(ctx, actor, models.AppNorthflank, connectionID, &credentials); err != nil {
		return nil, err
	}
	var body struct {
		Data struct {
			Projects []NorthflankResource `json:"projects"`
		} `json:"data"`
	}
	if err := l.doJSON(ctx, httpCall{URL: northflankAPIURL + "/v1/projects", Headers: bearer(credentials.APIToken)}, &body); err != nil || body.Data.Projects == nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Northflank", "error", err, "connectionId", connectionID)
		return []NorthflankResource{}, nil
	}
	return body.Data.Projects, nil
}

// ListNorthflankSecretGroups reads as no secret groups when Northflank refuses or fails.
func (l *Lookups) ListNorthflankSecretGroups(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectID string) ([]NorthflankResource, error) {
	var credentials northflankCredentials
	if _, err := l.connect(ctx, actor, models.AppNorthflank, connectionID, &credentials); err != nil {
		return nil, err
	}
	var body struct {
		Data struct {
			Secrets []NorthflankResource `json:"secrets"`
		} `json:"data"`
	}
	target := northflankAPIURL + "/v1/projects/" + projectID + "/secrets"
	if err := l.doJSON(ctx, httpCall{URL: target, Headers: bearer(credentials.APIToken)}, &body); err != nil || body.Data.Secrets == nil {
		l.logger.ErrorContext(ctx, "Failed to list Northflank secret groups", "error", err, "connectionId", connectionID, "projectId", projectID)
		return []NorthflankResource{}, nil
	}
	return body.Data.Secrets, nil
}
