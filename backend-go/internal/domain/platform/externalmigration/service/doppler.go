package service

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/externalmigration/models"
	"github.com/infisical/api/internal/platform/auth"
)

// DopplerAPIURL is Doppler's public API.
const DopplerAPIURL = "https://api.doppler.com"

// Doppler lists at most dopplerMaxPages pages of dopplerPageSize items, as the TS client does.
const (
	dopplerPageSize = 50
	dopplerMaxPages = 20
)

// DopplerConnections hands out the API token of a Doppler app connection the actor may connect with.
type DopplerConnections interface {
	DopplerToken(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) (string, error)
}

func (s *Service) DopplerProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]models.DopplerProject, error) {
	token, err := s.deps.Doppler.DopplerToken(ctx, actor, connectionID)
	if err != nil {
		return nil, err
	}
	return dopplerList(ctx, s, token, "/v3/projects", nil, func(page struct {
		Projects []struct {
			ID          string  `json:"id"`
			Slug        string  `json:"slug"`
			Name        string  `json:"name"`
			Description *string `json:"description"`
		} `json:"projects"`
	}) []models.DopplerProject {
		out := make([]models.DopplerProject, 0, len(page.Projects))
		for _, p := range page.Projects {
			out = append(out, models.DopplerProject{ID: p.ID, Slug: p.Slug, Name: p.Name, Description: p.Description})
		}
		return out
	})
}

func (s *Service) DopplerEnvironments(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectSlug string) ([]models.DopplerEnvironment, error) {
	token, err := s.deps.Doppler.DopplerToken(ctx, actor, connectionID)
	if err != nil {
		return nil, err
	}
	return dopplerList(ctx, s, token, "/v3/environments", url.Values{"project": {projectSlug}}, func(page struct {
		Environments []struct {
			ID       string  `json:"id"`
			Slug     string  `json:"slug"`
			Name     string  `json:"name"`
			Project  string  `json:"project"`
			ParentID *string `json:"parentId"`
		} `json:"environments"`
	}) []models.DopplerEnvironment {
		out := make([]models.DopplerEnvironment, 0, len(page.Environments))
		for _, e := range page.Environments {
			out = append(out, models.DopplerEnvironment{ID: e.ID, Slug: e.Slug, Name: e.Name, Project: e.Project, ParentID: e.ParentID})
		}
		return out
	})
}

func (s *Service) DopplerConfigs(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectSlug string) ([]models.DopplerConfig, error) {
	token, err := s.deps.Doppler.DopplerToken(ctx, actor, connectionID)
	if err != nil {
		return nil, err
	}
	return dopplerList(ctx, s, token, "/v3/configs", url.Values{"project": {projectSlug}}, func(page struct {
		Configs []struct {
			Name        string `json:"name"`
			Root        bool   `json:"root"`
			Locked      bool   `json:"locked"`
			Environment string `json:"environment"`
			Project     string `json:"project"`
		} `json:"configs"`
	}) []models.DopplerConfig {
		out := make([]models.DopplerConfig, 0, len(page.Configs))
		for _, c := range page.Configs {
			out = append(out, models.DopplerConfig{Name: c.Name, Root: c.Root, Locked: c.Locked, Environment: c.Environment, Project: c.Project})
		}
		return out
	})
}

// dopplerList reads pages until one comes back short or the page cap is reached.
func dopplerList[P any, T any](ctx context.Context, s *Service, token, path string, params url.Values, items func(P) []T) ([]T, error) {
	all := []T{}
	for page := 1; page <= dopplerMaxPages; page++ {
		query := url.Values{"page": {strconv.Itoa(page)}, "per_page": {strconv.Itoa(dopplerPageSize)}}
		for k, v := range params {
			query[k] = v
		}
		var body P
		if err := s.dopplerGet(ctx, token, path+"?"+query.Encode(), &body); err != nil {
			return nil, err
		}
		got := items(body)
		all = append(all, got...)
		if len(got) < dopplerPageSize {
			break
		}
	}
	return all, nil
}

func (s *Service) dopplerGet(ctx context.Context, token, pathAndQuery string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.deps.DopplerURL+pathAndQuery, http.NoBody)
	if err != nil {
		return fmt.Errorf("externalmigration.dopplerGet: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := s.deps.HTTP.Do(req)
	if err != nil {
		return fmt.Errorf("externalmigration.dopplerGet(%s): %w", req.URL.Path, err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("externalmigration.dopplerGet(%s): Doppler answered %d", req.URL.Path, res.StatusCode)
	}
	if err := json.NewDecoder(res.Body).Decode(out); err != nil {
		return fmt.Errorf("externalmigration.dopplerGet(%s): %w", req.URL.Path, err)
	}
	return nil
}
