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
	liteLLMListPreviewLimit = 10
	liteLLMListSearchLimit  = 50
)

type liteLLMCredentials struct {
	APIKey      string `json:"apiKey"`
	InstanceURL string `json:"instanceUrl"`
}

type LiteLLMListItem struct {
	ID   string
	Name string
}

// liteLLMPage is the page size and filter of a listing: a search returns more rows than a preview.
func liteLLMPage(filter, search string) url.Values {
	if search == "" {
		return url.Values{"page_size": {strconv.Itoa(liteLLMListPreviewLimit)}}
	}
	return url.Values{"page_size": {strconv.Itoa(liteLLMListSearchLimit)}, filter: {search}}
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func (l *Lookups) ListLiteLLMUsers(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, search string) ([]LiteLLMListItem, error) {
	var credentials liteLLMCredentials
	if _, err := l.connect(ctx, actor, models.AppLiteLLM, connectionID, &credentials); err != nil {
		return nil, err
	}
	var body struct {
		Users []struct {
			ID    string `json:"user_id"`
			Email string `json:"user_email"`
			Alias string `json:"user_alias"`
		} `json:"users"`
	}
	target := withQuery(trimTrailingSlash(credentials.InstanceURL)+"/user/list", liteLLMPage("user_email", search))
	if err := l.doJSON(ctx, httpCall{URL: target, Headers: bearer(credentials.APIKey)}, &body); err != nil {
		return nil, errutil.BadRequest("Failed to list LiteLLM users: %s", requestMessage(err))
	}
	items := make([]LiteLLMListItem, 0, len(body.Users))
	for _, user := range body.Users {
		items = append(items, LiteLLMListItem{ID: user.ID, Name: firstNonEmpty(user.Email, user.Alias, user.ID)})
	}
	return items, nil
}

func (l *Lookups) ListLiteLLMTeams(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, search string) ([]LiteLLMListItem, error) {
	var credentials liteLLMCredentials
	if _, err := l.connect(ctx, actor, models.AppLiteLLM, connectionID, &credentials); err != nil {
		return nil, err
	}
	var body struct {
		Teams []struct {
			ID    string `json:"team_id"`
			Alias string `json:"team_alias"`
		} `json:"teams"`
	}
	target := withQuery(trimTrailingSlash(credentials.InstanceURL)+"/v2/team/list", liteLLMPage("team_alias", search))
	if err := l.doJSON(ctx, httpCall{URL: target, Headers: bearer(credentials.APIKey)}, &body); err != nil {
		return nil, errutil.BadRequest("Failed to list LiteLLM teams: %s", requestMessage(err))
	}
	items := make([]LiteLLMListItem, 0, len(body.Teams))
	for _, team := range body.Teams {
		items = append(items, LiteLLMListItem{ID: team.ID, Name: firstNonEmpty(team.Alias, team.ID)})
	}
	return items, nil
}

func (l *Lookups) ListLiteLLMModels(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]LiteLLMListItem, error) {
	var credentials liteLLMCredentials
	if _, err := l.connect(ctx, actor, models.AppLiteLLM, connectionID, &credentials); err != nil {
		return nil, err
	}
	var body struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := l.doJSON(ctx, httpCall{URL: trimTrailingSlash(credentials.InstanceURL) + "/models", Headers: bearer(credentials.APIKey)}, &body); err != nil {
		return nil, errutil.BadRequest("Failed to list LiteLLM models: %s", requestMessage(err))
	}
	items := make([]LiteLLMListItem, 0, len(body.Data))
	for _, model := range body.Data {
		items = append(items, LiteLLMListItem{ID: model.ID, Name: model.ID})
	}
	return items, nil
}
