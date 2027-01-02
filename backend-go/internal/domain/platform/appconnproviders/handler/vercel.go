package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type vercelProjectsReq struct {
	ConnectionID  string  `path:"connectionId" validate:"uuid"`
	ProjectSearch *string `query:"projectSearch"`
}

type vercelEnvironment struct {
	ID          string   `json:"id"`
	Slug        string   `json:"slug"`
	Type        string   `json:"type"`
	Target      []string `json:"target,omitempty"`
	Description *string  `json:"description,omitempty"`
	CreatedAt   *float64 `json:"createdAt,omitempty"`
	UpdatedAt   *float64 `json:"updatedAt,omitempty"`
}

type vercelApp struct {
	ID              string              `json:"id"`
	Name            string              `json:"name"`
	Envs            []vercelEnvironment `json:"envs"`
	PreviewBranches []string            `json:"previewBranches"`
}

type vercelTeam struct {
	ID   string      `json:"id"`
	Name string      `json:"name"`
	Slug string      `json:"slug"`
	Apps []vercelApp `json:"apps"`
}

func (h *Handler) registerVercel(r *route.Router) {
	lookup(r, "/{connectionId}/projects", "listVercelProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *vercelProjectsReq) (*[]vercelTeam, error) {
			search := ""
			if req.ProjectSearch != nil {
				search = *req.ProjectSearch
			}
			teams, err := h.lookups.ListVercelProjects(ctx, actor, connectionID(req.ConnectionID), search)
			if err != nil {
				return nil, err
			}
			res := make([]vercelTeam, 0, len(teams))
			for _, team := range teams {
				item := vercelTeam{ID: team.ID, Name: team.Name, Slug: team.Slug, Apps: make([]vercelApp, 0, len(team.Apps))}
				for _, app := range team.Apps {
					envs := make([]vercelEnvironment, 0, len(app.Environments))
					for _, env := range app.Environments {
						envs = append(envs, vercelEnvironment(env))
					}
					item.Apps = append(item.Apps, vercelApp{ID: app.ID, Name: app.Name, Envs: envs, PreviewBranches: app.PreviewBranches})
				}
				res = append(res, item)
			}
			return &res, nil
		})
}
