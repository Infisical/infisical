package service

import (
	"context"
	"net/url"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const triggerDevCloudURL = "https://api.trigger.dev"

type triggerDevCredentials struct {
	APIKey      string `json:"apiKey"`
	InstanceURL string `json:"instanceUrl"`
}

func (c triggerDevCredentials) instanceURL() string {
	if c.InstanceURL == "" {
		return triggerDevCloudURL
	}
	return trimTrailingSlash(c.InstanceURL)
}

type TriggerDevOrganization struct {
	ID   string
	Name string
	Slug string
}

// TriggerDevProject is identified by its external reference (proj_...), which the env-vars API takes.
type TriggerDevProject struct {
	ID           string
	Name         string
	Organization TriggerDevOrganization
}

type TriggerDevEnvironment struct {
	ID   string `json:"id"`
	Slug string `json:"slug"`
	Type string `json:"type"`
}

// ListTriggerDevProjects reads as no projects when Trigger.dev refuses or fails.
func (l *Lookups) ListTriggerDevProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]TriggerDevProject, error) {
	var credentials triggerDevCredentials
	if _, err := l.connect(ctx, actor, models.AppTriggerDev, connectionID, &credentials); err != nil {
		return nil, err
	}
	var listed []struct {
		ExternalRef  string `json:"externalRef"`
		Name         string `json:"name"`
		Organization struct {
			ID    string `json:"id"`
			Title string `json:"title"`
			Slug  string `json:"slug"`
		} `json:"organization"`
	}
	if err := l.doJSON(ctx, httpCall{URL: credentials.instanceURL() + "/api/v1/projects", Headers: bearer(credentials.APIKey)}, &listed); err != nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Trigger.dev", "error", err)
		return []TriggerDevProject{}, nil
	}
	projects := make([]TriggerDevProject, 0, len(listed))
	for _, project := range listed {
		projects = append(projects, TriggerDevProject{
			ID:   project.ExternalRef,
			Name: project.Name,
			Organization: TriggerDevOrganization{
				ID: project.Organization.ID, Name: project.Organization.Title, Slug: project.Organization.Slug,
			},
		})
	}
	return projects, nil
}

// ListTriggerDevEnvironments reads as no environments when Trigger.dev refuses or fails.
func (l *Lookups) ListTriggerDevEnvironments(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectRef string) ([]TriggerDevEnvironment, error) {
	var credentials triggerDevCredentials
	if _, err := l.connect(ctx, actor, models.AppTriggerDev, connectionID, &credentials); err != nil {
		return nil, err
	}
	environments := []TriggerDevEnvironment{}
	target := credentials.instanceURL() + "/api/v1/projects/" + url.PathEscape(projectRef) + "/environments"
	if err := l.doJSON(ctx, httpCall{URL: target, Headers: bearer(credentials.APIKey)}, &environments); err != nil || environments == nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Trigger.dev", "error", err)
		return []TriggerDevEnvironment{}, nil
	}
	return environments, nil
}
