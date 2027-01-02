package service

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const (
	netlifyAPIURL = "https://api.netlify.com/api/v1"
	// Netlify reports no usable retry delay, so a rate-limited request waits a minute, three times at most.
	netlifyRateLimitWait     = time.Minute
	netlifyRateLimitAttempts = 3
)

type netlifyCredentials struct {
	AccessToken string `json:"accessToken"`
}

type NetlifyResource struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ListNetlifyAccounts reads as no accounts when Netlify refuses or fails.
func (l *Lookups) ListNetlifyAccounts(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]NetlifyResource, error) {
	return l.listNetlify(ctx, actor, connectionID, "/accounts", "accounts")
}

// ListNetlifySites reads as no sites when Netlify refuses or fails.
func (l *Lookups) ListNetlifySites(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, accountID string) ([]NetlifyResource, error) {
	return l.listNetlify(ctx, actor, connectionID, "/"+accountID+"/sites", "sites")
}

func (l *Lookups) listNetlify(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, path, what string) ([]NetlifyResource, error) {
	var credentials netlifyCredentials
	if _, err := l.connect(ctx, actor, models.AppNetlify, connectionID, &credentials); err != nil {
		return nil, err
	}
	resources := []NetlifyResource{}
	for attempt := 0; ; attempt++ {
		err := l.doJSON(ctx, httpCall{URL: netlifyAPIURL + path, Headers: bearer(credentials.AccessToken)}, &resources)
		if err == nil {
			break
		}
		if responseStatus(err) == http.StatusTooManyRequests && attempt < netlifyRateLimitAttempts {
			select {
			case <-time.After(netlifyRateLimitWait):
				continue
			case <-ctx.Done():
				err = errors.Join(err, ctx.Err())
			}
		}
		l.logger.ErrorContext(ctx, "Failed to list "+what+" on Netlify", "error", err)
		return []NetlifyResource{}, nil
	}
	if resources == nil {
		resources = []NetlifyResource{}
	}
	return resources, nil
}
