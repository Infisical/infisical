package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type portainerEnvironment struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

type portainerEnvironmentsRes struct {
	Environments []portainerEnvironment `json:"environments"`
}

type portainerStack struct {
	ID            int64  `json:"id"`
	Name          string `json:"name"`
	EnvironmentID int64  `json:"environmentId"`
	IsGitBased    bool   `json:"isGitBased"`
}

type portainerStacksRes struct {
	Stacks []portainerStack `json:"stacks"`
}

func (h *Handler) registerPortainer(r *route.Router) {
	lookup(r, "/{connectionId}/environments", "listPortainerEnvironments", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*portainerEnvironmentsRes, error) {
			environments, err := h.lookups.ListPortainerEnvironments(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := portainerEnvironmentsRes{Environments: make([]portainerEnvironment, 0, len(environments))}
			for _, environment := range environments {
				res.Environments = append(res.Environments, portainerEnvironment{ID: environment.ID, Name: environment.Name})
			}
			return &res, nil
		})

	lookup(r, "/{connectionId}/stacks", "listPortainerStacks", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*portainerStacksRes, error) {
			stacks, err := h.lookups.ListPortainerStacks(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := portainerStacksRes{Stacks: make([]portainerStack, 0, len(stacks))}
			for _, stack := range stacks {
				res.Stacks = append(res.Stacks, portainerStack{
					ID: stack.ID, Name: stack.Name, EnvironmentID: stack.EnvironmentID, IsGitBased: stack.IsGitBased,
				})
			}
			return &res, nil
		})
}
