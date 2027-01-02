package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// idName is the {id, name} item most listings return.
type idName struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type hasuraCloudProjectsRes struct {
	Projects []idName `json:"projects"`
}

func (h *Handler) registerHasuraCloud(r *route.Router) {
	route.Register(r, route.Route[connectionReq, hasuraCloudProjectsRes]{
		Method:      http.MethodGet,
		Path:        "/{connectionId}/projects",
		OperationID: "listHasuraCloudProjects",
		RateLimit:   route.ReadLimit,
		Auth:        sessionAuth(),
		Handler: func(ctx context.Context, req *connectionReq) (*hasuraCloudProjectsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projects, err := h.lookups.ListHasuraCloudProjects(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := hasuraCloudProjectsRes{Projects: make([]idName, 0, len(projects))}
			for _, project := range projects {
				res.Projects = append(res.Projects, idName{ID: project.ID, Name: project.Name})
			}
			return &res, nil
		},
	})
}
