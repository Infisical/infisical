package service

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const (
	supabaseCloudURL = "https://api.supabase.com"
	// Supabase reports no retry delay, so a rate-limited request waits a minute before each retry.
	supabaseRateLimitWait    = time.Minute
	supabaseRateLimitRetries = 4
)

type supabaseCredentials struct {
	AccessKey   string `json:"accessKey"`
	InstanceURL string `json:"instanceUrl"`
}

type SupabaseProject struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ListSupabaseProjects reads as no projects when Supabase refuses or fails.
func (l *Lookups) ListSupabaseProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]SupabaseProject, error) {
	var credentials supabaseCredentials
	if _, err := l.connect(ctx, actor, models.AppSupabase, connectionID, &credentials); err != nil {
		return nil, err
	}
	instanceURL := supabaseCloudURL
	if credentials.InstanceURL != "" {
		instanceURL = trimTrailingSlash(credentials.InstanceURL)
	}
	for attempt := 0; ; attempt++ {
		var projects []SupabaseProject
		err := l.doJSON(ctx, httpCall{URL: instanceURL + "/v1/projects", Headers: bearer(credentials.AccessKey)}, &projects)
		if err == nil {
			if projects == nil {
				projects = []SupabaseProject{}
			}
			return projects, nil
		}
		if responseStatus(err) == http.StatusTooManyRequests && attempt < supabaseRateLimitRetries {
			select {
			case <-time.After(supabaseRateLimitWait):
				continue
			case <-ctx.Done():
			}
		}
		l.logger.ErrorContext(ctx, "Failed to establish connection with Supabase", "error", err)
		return []SupabaseProject{}, nil
	}
}
