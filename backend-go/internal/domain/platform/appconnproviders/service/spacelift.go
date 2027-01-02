package service

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

type spaceliftCredentials struct {
	APIURL       string `json:"apiUrl"`
	APIKeyID     string `json:"apiKeyId"`
	APIKeySecret string `json:"apiKeySecret"`
}

type SpaceliftContext struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type spaceliftErrors []struct {
	Message string `json:"message"`
}

// ListSpaceliftContexts trades the API key for a token, then lists the contexts. A Spacelift
// failure reads as no contexts.
func (l *Lookups) ListSpaceliftContexts(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]SpaceliftContext, error) {
	var credentials spaceliftCredentials
	if _, err := l.connect(ctx, actor, models.AppSpacelift, connectionID, &credentials); err != nil {
		return nil, err
	}
	contexts, err := l.spaceliftContexts(ctx, credentials)
	if err != nil {
		l.logger.ErrorContext(ctx, "Failed to list Spacelift contexts", "error", err)
		return []SpaceliftContext{}, nil
	}
	return contexts, nil
}

func (l *Lookups) spaceliftContexts(ctx context.Context, credentials spaceliftCredentials) ([]SpaceliftContext, error) {
	endpoint := trimTrailingSlash(credentials.APIURL) + "/graphql"

	var granted struct {
		Data struct {
			APIKeyUser struct {
				JWT string `json:"jwt"`
			} `json:"apiKeyUser"`
		} `json:"data"`
		Errors spaceliftErrors `json:"errors"`
	}
	err := l.doJSON(ctx, httpCall{
		Method: http.MethodPost,
		URL:    endpoint,
		Body: map[string]any{
			"query":     `mutation GetSpaceliftToken($id: ID!, $secret: String!) { apiKeyUser(id: $id, secret: $secret) { jwt } }`,
			"variables": map[string]string{"id": credentials.APIKeyID, "secret": credentials.APIKeySecret},
		},
	}, &granted)
	if err != nil {
		return nil, err
	}
	if len(granted.Errors) > 0 || granted.Data.APIKeyUser.JWT == "" {
		return nil, errors.New("failed to authenticate with Spacelift")
	}

	var listed struct {
		Data struct {
			Contexts []SpaceliftContext `json:"contexts"`
		} `json:"data"`
		Errors spaceliftErrors `json:"errors"`
	}
	err = l.doJSON(ctx, httpCall{
		Method:  http.MethodPost,
		URL:     endpoint,
		Headers: bearer(granted.Data.APIKeyUser.JWT),
		Body:    map[string]string{"query": `{ contexts { id name } }`},
	}, &listed)
	if err != nil {
		return nil, err
	}
	if len(listed.Errors) > 0 {
		return nil, errors.New("failed to list Spacelift contexts: " + listed.Errors[0].Message)
	}
	if listed.Data.Contexts == nil {
		return []SpaceliftContext{}, nil
	}
	return listed.Data.Contexts, nil
}
