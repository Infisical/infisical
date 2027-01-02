package service

import (
	"context"
	"net/url"
	"strconv"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	openAIAPIURL           = "https://api.openai.com/v1"
	openAIProjectsPageSize = 100
	openAIProjectsMaxPages = 50
)

type openAICredentials struct {
	APIKey string `json:"apiKey"`
}

type OpenAIProject struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status"`
}

// ListOpenAIProjects returns the organization's active projects, up to the page cap.
func (l *Lookups) ListOpenAIProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]OpenAIProject, error) {
	var credentials openAICredentials
	if _, err := l.connect(ctx, actor, models.AppOpenAI, connectionID, &credentials); err != nil {
		return nil, err
	}
	projects := []OpenAIProject{}
	after := ""
	for page := 0; page < openAIProjectsMaxPages; page++ {
		params := url.Values{"limit": {strconv.Itoa(openAIProjectsPageSize)}}
		if after != "" {
			params.Set("after", after)
		}
		var body struct {
			Data    []OpenAIProject `json:"data"`
			HasMore bool            `json:"has_more"`
			LastID  string          `json:"last_id"`
		}
		target := withQuery(openAIAPIURL+"/organization/projects", params)
		if err := l.doJSON(ctx, httpCall{URL: target, Headers: bearer(credentials.APIKey)}, &body); err != nil {
			return nil, errutil.BadRequest("Failed to list OpenAI projects: %s", requestMessage(err))
		}
		for _, project := range body.Data {
			if project.Status == "active" {
				projects = append(projects, project)
			}
		}
		if !body.HasMore {
			break
		}
		after = body.LastID
	}
	return projects, nil
}
