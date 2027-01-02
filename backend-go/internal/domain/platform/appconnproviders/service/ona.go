package service

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const (
	onaAPIURL           = "https://app.gitpod.io/api"
	onaListProjectsPath = "/gitpod.v1.ProjectService/ListProjects"
	onaPageSize         = 100
)

type onaCredentials struct {
	PersonalAccessToken string `json:"personalAccessToken"`
}

type OnaProject struct {
	ID   string
	Name string
}

// ListOnaProjects follows every page. An Ona failure reads as no projects.
func (l *Lookups) ListOnaProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]OnaProject, error) {
	var credentials onaCredentials
	if _, err := l.connect(ctx, actor, models.AppOna, connectionID, &credentials); err != nil {
		return nil, err
	}
	projects := []OnaProject{}
	token := ""
	for {
		pagination := map[string]any{"pageSize": onaPageSize}
		if token != "" {
			pagination["token"] = token
		}
		var page struct {
			Projects []struct {
				ID       string `json:"id"`
				Metadata struct {
					Name string `json:"name"`
				} `json:"metadata"`
			} `json:"projects"`
			Pagination struct {
				NextToken string `json:"nextToken"`
			} `json:"pagination"`
		}
		err := l.doJSON(ctx, httpCall{
			Method:  http.MethodPost,
			URL:     onaAPIURL + onaListProjectsPath,
			Headers: bearer(credentials.PersonalAccessToken),
			Body:    map[string]any{"pagination": pagination},
		}, &page)
		if err != nil {
			l.logger.ErrorContext(ctx, "Failed to establish connection with Ona", "error", err)
			return []OnaProject{}, nil
		}
		for _, project := range page.Projects {
			projects = append(projects, OnaProject{ID: project.ID, Name: project.Metadata.Name})
		}
		token = page.Pagination.NextToken
		if token == "" {
			return projects, nil
		}
	}
}
