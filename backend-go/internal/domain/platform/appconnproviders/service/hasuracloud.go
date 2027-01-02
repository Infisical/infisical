package service

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const hasuraCloudAPIURL = "https://data.pro.hasura.io/v1/graphql"

type hasuraCloudCredentials struct {
	AccessToken string `json:"accessToken"`
}

type HasuraCloudProject struct {
	ID       string
	Name     string
	TenantID string
}

// ListHasuraCloudProjects reads as no projects when Hasura Cloud refuses or fails.
func (l *Lookups) ListHasuraCloudProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]HasuraCloudProject, error) {
	var credentials hasuraCloudCredentials
	if _, err := l.connect(ctx, actor, models.AppHasuraCloud, connectionID, &credentials); err != nil {
		return nil, err
	}
	var body struct {
		Data *struct {
			Projects []struct {
				ID     string `json:"id"`
				Name   string `json:"name"`
				Tenant struct {
					ID string `json:"id"`
				} `json:"tenant"`
			} `json:"projects"`
		} `json:"data"`
		Errors []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	err := l.doJSON(ctx, httpCall{
		Method:  http.MethodPost,
		URL:     hasuraCloudAPIURL,
		Headers: map[string]string{"Authorization": "pat " + credentials.AccessToken},
		Body:    map[string]any{"query": "query listProjects { projects { id name tenant { id } } }"},
	}, &body)
	if err != nil || len(body.Errors) > 0 || body.Data == nil || body.Data.Projects == nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Hasura Cloud", "error", err)
		return []HasuraCloudProject{}, nil
	}
	projects := make([]HasuraCloudProject, 0, len(body.Data.Projects))
	for _, project := range body.Data.Projects {
		projects = append(projects, HasuraCloudProject{ID: project.ID, Name: project.Name, TenantID: project.Tenant.ID})
	}
	return projects, nil
}
