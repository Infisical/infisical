package service

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const (
	vercelAPIURL = "https://api.vercel.com"
	// A project search shows at most this many projects per team.
	vercelProjectsPerTeam = 10
)

type vercelCredentials struct {
	APIToken string `json:"apiToken"`
}

type VercelEnvironment struct {
	ID          string   `json:"id"`
	Slug        string   `json:"slug"`
	Type        string   `json:"type"`
	Target      []string `json:"target"`
	Description *string  `json:"description"`
	CreatedAt   *float64 `json:"createdAt"`
	UpdatedAt   *float64 `json:"updatedAt"`
}

type VercelApp struct {
	ID              string
	Name            string
	Environments    []VercelEnvironment
	PreviewBranches []string
}

type VercelTeam struct {
	ID   string
	Name string
	Slug string
	Apps []VercelApp
}

type vercelNamed struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// ListVercelProjects lists every team the token can see, plus the personal account, each with the
// projects matching search. A team whose projects cannot be listed is left out; a failure listing
// the teams reads as none.
func (l *Lookups) ListVercelProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, search string) ([]VercelTeam, error) {
	var credentials vercelCredentials
	if _, err := l.connect(ctx, actor, models.AppVercel, connectionID, &credentials); err != nil {
		return nil, err
	}
	client := vercelClient{lookups: l, token: credentials.APIToken}
	teams, err := client.teams(ctx)
	if err != nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Vercel", "error", err)
		return []VercelTeam{}, nil
	}
	listed := make([]VercelTeam, 0, len(teams))
	for _, team := range teams {
		params := url.Values{"teamId": {team.ID}, "limit": {"10"}}
		if search != "" {
			params.Set("search", search)
		}
		var projects []vercelNamed
		if err := client.pages(ctx, vercelAPIURL+"/v10/projects", params, "projects", vercelProjectsPerTeam, &projects); err != nil {
			continue
		}
		apps := make([]VercelApp, 0, len(projects))
		for _, project := range projects {
			apps = append(apps, VercelApp{
				ID:              project.ID,
				Name:            project.Name,
				Environments:    client.environments(ctx, project.Name, team.ID),
				PreviewBranches: client.previewBranches(ctx, project.ID),
			})
		}
		listed = append(listed, VercelTeam{ID: team.ID, Name: team.Name, Slug: team.Slug, Apps: apps})
	}
	return listed, nil
}

type vercelClient struct {
	lookups *Lookups
	token   string
}

func (c vercelClient) headers() map[string]string {
	headers := bearer(c.token)
	headers["Accept-Encoding"] = "application/json"
	return headers
}

func (c vercelClient) teams(ctx context.Context) ([]vercelNamed, error) {
	var teams []vercelNamed
	if err := c.pages(ctx, vercelAPIURL+"/v2/teams", nil, "teams", 0, &teams); err != nil {
		return nil, err
	}
	var account struct {
		User *struct {
			ID       string `json:"id"`
			Name     string `json:"name"`
			Username string `json:"username"`
		} `json:"user"`
	}
	if err := c.lookups.doJSON(ctx, httpCall{URL: vercelAPIURL + "/v2/user", Headers: c.headers()}, &account); err != nil {
		return nil, err
	}
	if account.User != nil {
		teams = append(teams, vercelNamed{
			ID:   account.User.ID,
			Name: firstNonEmpty(account.User.Name, "Personal Account"),
			Slug: firstNonEmpty(account.User.Username, "personal"),
		})
	}
	return teams, nil
}

func (c vercelClient) environments(ctx context.Context, projectName, teamID string) []VercelEnvironment {
	environments := []VercelEnvironment{}
	target := vercelAPIURL + "/v10/projects/" + projectName + "/custom-environments?teamId=" + teamID
	if err := c.pages(ctx, target, nil, "environments", 0, &environments); err != nil {
		return []VercelEnvironment{}
	}
	return environments
}

func (c vercelClient) previewBranches(ctx context.Context, projectID string) []string {
	var listed []struct {
		Ref string `json:"ref"`
	}
	target := withQuery(vercelAPIURL+"/v1/integrations/git-branches", url.Values{"projectId": {projectID}})
	branches := []string{}
	if err := c.lookups.doJSON(ctx, httpCall{URL: target, Headers: c.headers()}, &listed); err != nil {
		return branches
	}
	for _, branch := range listed {
		if branch.Ref != "main" {
			branches = append(branches, branch.Ref)
		}
	}
	return branches
}

// pages appends every page of a listing to out, a pointer to a slice. Items sit under field, or
// under "data" when the response has no such field. maxItems stops the paging once reached (0: no cap).
func (c vercelClient) pages(ctx context.Context, target string, params url.Values, field string, maxItems int, out any) error {
	if params == nil {
		params = url.Values{}
	}
	if !params.Has("limit") {
		params.Set("limit", "100")
	}
	var all []json.RawMessage
	for {
		var page map[string]json.RawMessage
		if err := c.lookups.doJSON(ctx, httpCall{URL: withQuery(target, params), Headers: c.headers()}, &page); err != nil {
			return err
		}
		raw, ok := page[field]
		if !ok {
			raw = page["data"]
		}
		var items []json.RawMessage
		if json.Unmarshal(raw, &items) != nil || items == nil {
			return errors.New("vercel listing is not an array")
		}
		all = append(all, items...)

		var pagination struct {
			Next json.Number `json:"next"`
		}
		_ = json.Unmarshal(page["pagination"], &pagination)
		if pagination.Next == "" || pagination.Next == "0" || (maxItems > 0 && len(all) >= maxItems) {
			break
		}
		params.Set("since", pagination.Next.String())
	}
	joined, err := json.Marshal(all)
	if err != nil {
		return err
	}
	return json.Unmarshal(joined, out)
}
