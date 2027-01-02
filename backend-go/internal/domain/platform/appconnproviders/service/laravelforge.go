package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const laravelForgeAPIURL = "https://forge.laravel.com"

type laravelForgeCredentials struct {
	APIToken string `json:"apiToken"`
}

type LaravelForgeResource struct {
	ID   string
	Name string
	Slug string // organizations only
}

type laravelForgeItem struct {
	ID         string `json:"id"`
	Attributes struct {
		Name string `json:"name"`
		Slug string `json:"slug"`
	} `json:"attributes"`
}

func (l *Lookups) ListLaravelForgeOrganizations(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]LaravelForgeResource, error) {
	return l.listLaravelForge(ctx, actor, connectionID, "/api/orgs", "organizations")
}

func (l *Lookups) ListLaravelForgeServers(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, organizationSlug string) ([]LaravelForgeResource, error) {
	return l.listLaravelForge(ctx, actor, connectionID, "/api/orgs/"+organizationSlug+"/servers", "servers")
}

func (l *Lookups) ListLaravelForgeSites(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, organizationSlug, serverID string) ([]LaravelForgeResource, error) {
	return l.listLaravelForge(ctx, actor, connectionID, "/api/orgs/"+organizationSlug+"/servers/"+serverID+"/sites", "sites")
}

// listLaravelForge follows every page of a listing. A Laravel Forge failure reads as an empty list.
func (l *Lookups) listLaravelForge(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, path, what string) ([]LaravelForgeResource, error) {
	var credentials laravelForgeCredentials
	if _, err := l.connect(ctx, actor, models.AppLaravelForge, connectionID, &credentials); err != nil {
		return nil, err
	}
	resources := []LaravelForgeResource{}
	next := laravelForgeAPIURL + path
	for next != "" {
		var page struct {
			Data  []laravelForgeItem `json:"data"`
			Links struct {
				Next string `json:"next"`
			} `json:"links"`
		}
		err := l.doJSON(ctx, httpCall{URL: next, Headers: bearer(credentials.APIToken)}, &page)
		if err != nil || page.Data == nil {
			l.logger.ErrorContext(ctx, "Failed to list "+what+" for Laravel Forge connection", "error", err)
			return []LaravelForgeResource{}, nil
		}
		for _, item := range page.Data {
			resources = append(resources, LaravelForgeResource{ID: item.ID, Name: item.Attributes.Name, Slug: item.Attributes.Slug})
		}
		next = page.Links.Next
	}
	return resources, nil
}
