package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type liteLLMSearchReq struct {
	ConnectionID string  `path:"connectionId" validate:"uuid"`
	Search       *string `query:"search"`
}

func (r *liteLLMSearchReq) search() string {
	if r.Search == nil {
		return ""
	}
	return strings.TrimSpace(*r.Search)
}

type liteLLMUsersRes struct {
	Users []idName `json:"users"`
}

type liteLLMTeamsRes struct {
	Teams []idName `json:"teams"`
}

type liteLLMModelsRes struct {
	Models []idName `json:"models"`
}

func liteLLMItems(items []service.LiteLLMListItem) []idName {
	res := make([]idName, 0, len(items))
	for _, item := range items {
		res = append(res, idName{ID: item.ID, Name: item.Name})
	}
	return res
}

func (h *Handler) registerLiteLLM(r *route.Router) {
	route.Register(r, route.Route[liteLLMSearchReq, liteLLMUsersRes]{
		Method:      http.MethodGet,
		Path:        "/{connectionId}/users",
		OperationID: "listLiteLLMUsers",
		RateLimit:   route.ReadLimit,
		Auth:        sessionAuth(),
		Handler: func(ctx context.Context, req *liteLLMSearchReq) (*liteLLMUsersRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			users, err := h.lookups.ListLiteLLMUsers(ctx, actor, connectionID(req.ConnectionID), req.search())
			if err != nil {
				return nil, err
			}
			return &liteLLMUsersRes{Users: liteLLMItems(users)}, nil
		},
	})

	route.Register(r, route.Route[liteLLMSearchReq, liteLLMTeamsRes]{
		Method:      http.MethodGet,
		Path:        "/{connectionId}/teams",
		OperationID: "listLiteLLMTeams",
		RateLimit:   route.ReadLimit,
		Auth:        sessionAuth(),
		Handler: func(ctx context.Context, req *liteLLMSearchReq) (*liteLLMTeamsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			teams, err := h.lookups.ListLiteLLMTeams(ctx, actor, connectionID(req.ConnectionID), req.search())
			if err != nil {
				return nil, err
			}
			return &liteLLMTeamsRes{Teams: liteLLMItems(teams)}, nil
		},
	})

	route.Register(r, route.Route[connectionReq, liteLLMModelsRes]{
		Method:      http.MethodGet,
		Path:        "/{connectionId}/models",
		OperationID: "listLiteLLMModels",
		RateLimit:   route.ReadLimit,
		Auth:        sessionAuth(),
		Handler: func(ctx context.Context, req *connectionReq) (*liteLLMModelsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			models, err := h.lookups.ListLiteLLMModels(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			return &liteLLMModelsRes{Models: liteLLMItems(models)}, nil
		},
	})
}
