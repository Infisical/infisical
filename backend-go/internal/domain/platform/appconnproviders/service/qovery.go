package service

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const (
	qoveryAPIURL     = "https://api.qovery.com"
	qoveryPageSize   = 100
	qoveryMaxPages   = 1000
	qoveryMaxRetries = 5
	qoveryRetryDelay = 2 * time.Second
)

type qoveryCredentials struct {
	AccessToken string `json:"accessToken"`
}

type QoveryResource struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func (l *Lookups) ListQoveryOrganizations(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]QoveryResource, error) {
	return l.listQovery(ctx, actor, connectionID, "/organization", "organizations")
}

func (l *Lookups) ListQoveryProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, organizationID string) ([]QoveryResource, error) {
	return l.listQovery(ctx, actor, connectionID, "/organization/"+organizationID+"/project", "projects")
}

func (l *Lookups) ListQoveryEnvironments(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectID string) ([]QoveryResource, error) {
	return l.listQovery(ctx, actor, connectionID, "/project/"+projectID+"/environment", "environments")
}

// listQovery walks every page of a listing. A Qovery failure reads as an empty list.
func (l *Lookups) listQovery(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, path, what string) ([]QoveryResource, error) {
	var credentials qoveryCredentials
	if _, err := l.connect(ctx, actor, models.AppQovery, connectionID, &credentials); err != nil {
		return nil, err
	}
	resources := []QoveryResource{}
	totalPages := 1
	for page := 1; page <= totalPages && page <= qoveryMaxPages; page++ {
		var body struct {
			Results    []QoveryResource `json:"results"`
			Pagination *struct {
				TotalPages *int `json:"total_pages"`
			} `json:"pagination"`
		}
		target := withQuery(qoveryAPIURL+path, url.Values{"page": {strconv.Itoa(page)}, "page_size": {strconv.Itoa(qoveryPageSize)}})
		if err := l.qoveryGet(ctx, target, credentials.AccessToken, &body); err != nil {
			l.logger.ErrorContext(ctx, "Failed to list "+what+" for Qovery connection", "error", err)
			return []QoveryResource{}, nil
		}
		resources = append(resources, body.Results...)
		totalPages = page
		if body.Pagination != nil && body.Pagination.TotalPages != nil {
			totalPages = *body.Pagination.TotalPages
		}
	}
	return resources, nil
}

// qoveryGet retries a rate-limited request after a short wait.
func (l *Lookups) qoveryGet(ctx context.Context, target, token string, out any) error {
	for attempt := 0; ; attempt++ {
		err := l.doJSON(ctx, httpCall{URL: target, Headers: map[string]string{"Authorization": "Token " + token, "Accept": "application/json"}}, out)
		if responseStatus(err) != http.StatusTooManyRequests || attempt >= qoveryMaxRetries {
			return err
		}
		select {
		case <-time.After(qoveryRetryDelay):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
