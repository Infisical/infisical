package handler

import (
	"context"
	"strings"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type triggerDevOrganization struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type triggerDevProject struct {
	ID           string                 `json:"id"`
	Name         string                 `json:"name"`
	Organization triggerDevOrganization `json:"organization"`
}

type triggerDevEnvironmentsReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid"`
	ProjectRef   string `query:"projectRef" validate:"required"`
}

type triggerDevEnvironment struct {
	ID   string `json:"id"`
	Slug string `json:"slug"`
	Type string `json:"type"`
}

func (h *Handler) registerTriggerDev(r *route.Router) {
	lookup(r, "/{connectionId}/projects", "listTriggerDevProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]triggerDevProject, error) {
			projects, err := h.lookups.ListTriggerDevProjects(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]triggerDevProject, 0, len(projects))
			for _, project := range projects {
				res = append(res, triggerDevProject{
					ID:           project.ID,
					Name:         project.Name,
					Organization: triggerDevOrganization(project.Organization),
				})
			}
			return &res, nil
		})

	lookup(r, "/{connectionId}/environments", "listTriggerDevEnvironments", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *triggerDevEnvironmentsReq) (*[]triggerDevEnvironment, error) {
			projectRef := strings.TrimSpace(req.ProjectRef)
			if projectRef == "" {
				return nil, errutil.Invalid("String must contain at least 1 character(s)", "projectRef")
			}
			environments, err := h.lookups.ListTriggerDevEnvironments(ctx, actor, connectionID(req.ConnectionID), projectRef)
			if err != nil {
				return nil, err
			}
			res := make([]triggerDevEnvironment, 0, len(environments))
			for _, environment := range environments {
				res = append(res, triggerDevEnvironment(environment))
			}
			return &res, nil
		})
}
