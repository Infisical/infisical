package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// VcsConnection is IacVcsConnectionSchema.
type VcsConnection struct {
	ID                      string             `json:"id"`
	ProjectID               string             `json:"projectId"`
	Provider                models.VcsProvider `json:"provider"`
	AppConnectionID         string             `json:"appConnectionId"`
	Repository              string             `json:"repository"`
	Branch                  string             `json:"branch"`
	SpeculativePlansEnabled bool               `json:"speculativePlansEnabled"`
	PostPlanComments        bool               `json:"postPlanComments"`
}

func toVcsConnection(c *models.VcsConnection) *VcsConnection {
	rec := c.Record()
	return &VcsConnection{
		ID: rec.ID, ProjectID: rec.ProjectID, Provider: rec.Provider, AppConnectionID: rec.AppConnectionID,
		Repository: rec.Repository, Branch: rec.Branch, SpeculativePlansEnabled: rec.SpeculativePlansEnabled,
		PostPlanComments: rec.PostPlanComments,
	}
}

type (
	vcsConnectionRes struct {
		Connection *VcsConnection `json:"connection"`
	}
	saveVcsConnectionReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		Body      struct {
			AppConnectionID         string `json:"appConnectionId" validate:"required,uuid"`
			Repository              string `json:"repository" validate:"required"`
			Branch                  string `json:"branch" validate:"required"`
			SpeculativePlansEnabled *bool  `json:"speculativePlansEnabled,omitempty"`
			PostPlanComments        *bool  `json:"postPlanComments,omitempty"`
		}
	}
)

func (h *Handler) registerVcs(r *route.Router) {
	route.Register(r, route.Route[projectReq, vcsConnectionRes]{
		Method: http.MethodGet, Path: "/{projectId}/vcs-connection",
		OperationID: "getIacVcsConnection", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *projectReq) (*vcsConnectionRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			connection, err := h.svc.VcsConnection(ctx, actor, req.ProjectID)
			if err != nil || connection == nil {
				return &vcsConnectionRes{}, err
			}
			return &vcsConnectionRes{Connection: toVcsConnection(connection)}, nil
		},
	})

	route.Register(r, route.Route[saveVcsConnectionReq, vcsConnectionRes]{
		Method: http.MethodPut, Path: "/{projectId}/vcs-connection",
		OperationID: "saveIacVcsConnection", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *saveVcsConnectionReq) (*vcsConnectionRes, error) {
			b := &req.Body
			var c fieldCheck
			repository := c.text(&b.Repository, "repository", 3, 255)
			branch := c.text(&b.Branch, "branch", 1, 255)
			if err := c.err(); err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			connection, err := h.svc.ConnectRepository(ctx, actor, req.ProjectID, models.VcsSettings{
				AppConnectionID: b.AppConnectionID, Repository: *repository, Branch: *branch,
				SpeculativePlansEnabled: b.SpeculativePlansEnabled == nil || *b.SpeculativePlansEnabled,
				PostPlanComments:        b.PostPlanComments == nil || *b.PostPlanComments,
			})
			if err != nil {
				return nil, err
			}
			return &vcsConnectionRes{Connection: toVcsConnection(connection)}, nil
		},
	})

	route.Register(r, route.Route[projectReq, vcsConnectionRes]{
		Method: http.MethodDelete, Path: "/{projectId}/vcs-connection",
		OperationID: "deleteIacVcsConnection", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *projectReq) (*vcsConnectionRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			connection, err := h.svc.DisconnectRepository(ctx, actor, req.ProjectID)
			if err != nil {
				return nil, err
			}
			return &vcsConnectionRes{Connection: toVcsConnection(connection)}, nil
		},
	})
}
