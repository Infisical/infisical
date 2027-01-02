package service

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	openRouterAPIURL             = "https://openrouter.ai/api/v1"
	openRouterWorkspacesPageSize = 100
	openRouterWorkspacesMaxPages = 50
)

type openRouterCredentials struct {
	APIKey string `json:"apiKey"`
}

type OpenRouterWorkspace struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// ListOpenRouterWorkspaces reads up to the page cap; a listing longer than that is cut short and logged.
func (l *Lookups) ListOpenRouterWorkspaces(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]OpenRouterWorkspace, error) {
	var credentials openRouterCredentials
	if _, err := l.connect(ctx, actor, models.AppOpenRouter, connectionID, &credentials); err != nil {
		return nil, err
	}
	workspaces := []OpenRouterWorkspace{}
	total := 0
	for page := 0; page < openRouterWorkspacesMaxPages; page++ {
		var body struct {
			Data       []OpenRouterWorkspace `json:"data"`
			TotalCount *int                  `json:"total_count"`
		}
		target := withQuery(openRouterAPIURL+"/workspaces", url.Values{
			"offset": {strconv.Itoa(page * openRouterWorkspacesPageSize)},
			"limit":  {strconv.Itoa(openRouterWorkspacesPageSize)},
		})
		if err := l.doJSON(ctx, httpCall{URL: target, Headers: bearer(credentials.APIKey)}, &body); err != nil {
			return nil, errutil.BadRequest("Failed to list OpenRouter workspaces: %s", openRouterErrorMessage(err))
		}
		workspaces = append(workspaces, body.Data...)
		total = len(workspaces)
		if body.TotalCount != nil {
			total = *body.TotalCount
		}
		if len(body.Data) == 0 || len(workspaces) >= total {
			break
		}
	}
	if len(workspaces) < total {
		l.logger.WarnContext(ctx, "listOpenRouterWorkspaces: reached page cap",
			"connectionId", connectionID, "returned", len(workspaces), "totalCount", total)
	}
	return workspaces, nil
}

// openRouterErrorMessage prefers the message OpenRouter put in its error body.
func openRouterErrorMessage(err error) string {
	var failed *statusError
	if errors.As(err, &failed) {
		var body struct {
			Error struct {
				Message *string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(failed.Body, &body) == nil && body.Error.Message != nil {
			return *body.Error.Message
		}
	}
	return requestMessage(err)
}
