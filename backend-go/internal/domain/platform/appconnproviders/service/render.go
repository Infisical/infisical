package service

import (
	"context"
	"net/url"
	"strconv"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const (
	renderAPIURL   = "https://api.render.com"
	renderPageSize = 100
	renderMaxPages = 10
)

type renderCredentials struct {
	APIKey string `json:"apiKey"`
}

type RenderResource struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// renderItem is one row of a Render listing: the resource sits under a key named for its kind.
type renderItem struct {
	Cursor   string         `json:"cursor"`
	Service  RenderResource `json:"service"`
	EnvGroup RenderResource `json:"envGroup"`
}

// ListRenderServices reads as no services when Render refuses or fails.
func (l *Lookups) ListRenderServices(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]RenderResource, error) {
	items, err := l.listRender(ctx, actor, connectionID, "/v1/services")
	if err != nil {
		return nil, err
	}
	services := make([]RenderResource, 0, len(items))
	for _, item := range items {
		services = append(services, item.Service)
	}
	return services, nil
}

// ListRenderEnvironmentGroups reads as no groups when Render refuses or fails.
func (l *Lookups) ListRenderEnvironmentGroups(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]RenderResource, error) {
	items, err := l.listRender(ctx, actor, connectionID, "/v1/env-groups")
	if err != nil {
		return nil, err
	}
	groups := make([]RenderResource, 0, len(items))
	for _, item := range items {
		groups = append(groups, item.EnvGroup)
	}
	return groups, nil
}

// listRender follows the cursor up to the page cap; a longer listing is cut short and logged.
func (l *Lookups) listRender(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, path string) ([]renderItem, error) {
	var credentials renderCredentials
	if _, err := l.connect(ctx, actor, models.AppRender, connectionID, &credentials); err != nil {
		return nil, err
	}
	var items []renderItem
	cursor := ""
	for page := 0; page < renderMaxPages; page++ {
		params := url.Values{"limit": {strconv.Itoa(renderPageSize)}}
		if cursor != "" {
			params.Set("cursor", cursor)
		}
		var listed []renderItem
		headers := bearer(credentials.APIKey)
		headers["Accept-Encoding"] = "application/json"
		if err := l.doJSON(ctx, httpCall{URL: withQuery(renderAPIURL+path, params), Headers: headers}, &listed); err != nil {
			l.logger.ErrorContext(ctx, "Failed to list "+path+" for Render connection", "error", err)
			return nil, nil
		}
		items = append(items, listed...)
		if len(listed) < renderPageSize {
			return items, nil
		}
		cursor = listed[len(listed)-1].Cursor
	}
	l.logger.WarnContext(ctx, "Render listing truncated at the page cap", "path", path, "count", len(items))
	return items, nil
}
