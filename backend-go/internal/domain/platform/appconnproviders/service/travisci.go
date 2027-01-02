package service

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const travisCIAPIURL = "https://api.travis-ci.com"

type travisCICredentials struct {
	APIToken string `json:"apiToken"`
}

type TravisCIRepository struct {
	ID   string
	Name string
	Slug string
}

type TravisCIBranch struct {
	Name      string
	IsDefault bool
}

type travisCIPagination struct {
	IsLast bool `json:"is_last"`
	Next   *struct {
		Href string `json:"@href"`
	} `json:"next"`
}

// nextURL is the following page, empty on the last one.
func (p *travisCIPagination) nextURL() string {
	if p == nil || p.IsLast || p.Next == nil || p.Next.Href == "" {
		return ""
	}
	if strings.HasPrefix(p.Next.Href, "http") {
		return p.Next.Href
	}
	return travisCIAPIURL + p.Next.Href
}

func travisCIHeaders(token string) map[string]string {
	return map[string]string{"Authorization": "token " + token, "Travis-API-Version": "3"}
}

// ListTravisCIRepositories reads as no repositories when Travis CI refuses or fails.
func (l *Lookups) ListTravisCIRepositories(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]TravisCIRepository, error) {
	var credentials travisCICredentials
	if _, err := l.connect(ctx, actor, models.AppTravisCI, connectionID, &credentials); err != nil {
		return nil, err
	}
	repositories := []TravisCIRepository{}
	for next := travisCIAPIURL + "/repos"; next != ""; {
		var page struct {
			Pagination   *travisCIPagination `json:"@pagination"`
			Repositories []struct {
				ID   json.RawMessage `json:"id"` // a number or a string
				Slug string          `json:"slug"`
			} `json:"repositories"`
		}
		if err := l.doJSON(ctx, httpCall{URL: next, Headers: travisCIHeaders(credentials.APIToken)}, &page); err != nil {
			l.logger.ErrorContext(ctx, "Failed to list Travis CI repositories", "error", err)
			return []TravisCIRepository{}, nil
		}
		for _, repository := range page.Repositories {
			name := repository.Slug
			if parts := strings.Split(repository.Slug, "/"); len(parts) > 1 {
				name = parts[1]
			}
			repositories = append(repositories, TravisCIRepository{
				ID:   strings.Trim(string(repository.ID), `"`),
				Name: name,
				Slug: repository.Slug,
			})
		}
		next = page.Pagination.nextURL()
	}
	return repositories, nil
}

// ListTravisCIBranches reads as no branches when Travis CI refuses or fails.
func (l *Lookups) ListTravisCIBranches(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, repositoryID string) ([]TravisCIBranch, error) {
	var credentials travisCICredentials
	if _, err := l.connect(ctx, actor, models.AppTravisCI, connectionID, &credentials); err != nil {
		return nil, err
	}
	branches := []TravisCIBranch{}
	for next := travisCIAPIURL + "/repo/" + url.PathEscape(repositoryID) + "/branches"; next != ""; {
		var page struct {
			Pagination *travisCIPagination `json:"@pagination"`
			Branches   []struct {
				Name          string `json:"name"`
				DefaultBranch bool   `json:"default_branch"`
			} `json:"branches"`
		}
		if err := l.doJSON(ctx, httpCall{URL: next, Headers: travisCIHeaders(credentials.APIToken)}, &page); err != nil {
			l.logger.ErrorContext(ctx, "Failed to list Travis CI branches", "error", err)
			return []TravisCIBranch{}, nil
		}
		for _, branch := range page.Branches {
			branches = append(branches, TravisCIBranch{Name: branch.Name, IsDefault: branch.DefaultBranch})
		}
		next = page.Pagination.nextURL()
	}
	return branches, nil
}
