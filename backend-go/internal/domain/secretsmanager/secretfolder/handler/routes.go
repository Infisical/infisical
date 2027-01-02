package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type (
	createReq struct {
		Body struct {
			ProjectID string `json:"projectId" validate:"required" doc:"The ID of the project."`
			folderBody
		}
	}
	updateReq struct {
		FolderID string `path:"folderId" doc:"The ID of the folder to update."`
		Body     struct {
			ProjectID string `json:"projectId" validate:"required" doc:"The ID of the project."`
			folderBody
		}
	}
	deleteReq struct {
		FolderIDOrName string `path:"folderIdOrName" doc:"The ID or name of the folder to delete."`
		Body           struct {
			ProjectID string `json:"projectId" validate:"required" doc:"The ID of the project."`
			deleteBody
		}
	}
	listReq struct {
		ProjectID string `query:"projectId" validate:"required" doc:"The ID of the project."`
		listQuery
	}

	legacyCreateReq struct {
		Body struct {
			WorkspaceID string `json:"workspaceId" validate:"required" doc:"The ID of the project."`
			folderBody
		}
	}
	legacyUpdateReq struct {
		FolderID string `path:"folderId" doc:"The ID of the folder to update."`
		Body     struct {
			WorkspaceID string `json:"workspaceId" validate:"required" doc:"The ID of the project."`
			folderBody
		}
	}
	legacyDeleteReq struct {
		FolderIDOrName string `path:"folderIdOrName" doc:"The ID or name of the folder to delete."`
		Body           struct {
			WorkspaceID string `json:"workspaceId" validate:"required" doc:"The ID of the project."`
			deleteBody
		}
	}
	legacyListReq struct {
		WorkspaceID string `query:"workspaceId" validate:"required" doc:"The ID of the project."`
		listQuery
	}
)

// RegisterV2 mounts the routes; the caller supplies the /api/v2/folders prefix.
func (h *Handler) RegisterV2(r *route.Router) {
	route.Register(r, route.Route[createReq, folderRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createSecretFolder", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: everyAuth,
		Validate: func(_ context.Context, req *createReq) error { return req.Body.validate() },
		Handler: func(ctx context.Context, req *createReq) (*folderRes, error) {
			return h.create(ctx, req.Body.ProjectID, req.Body.folderBody)
		},
	})
	route.Register(r, route.Route[batchReq, batchRes]{
		Method: http.MethodPatch, Path: "/batch", OperationID: "updateSecretFoldersBatch", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: everyAuth,
		Validate: func(_ context.Context, req *batchReq) error { return req.Body.validate() },
		Handler:  h.updateBatch,
	})
	route.Register(r, route.Route[updateReq, folderRes]{
		Method: http.MethodPatch, Path: "/{folderId}", OperationID: "updateSecretFolder", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: everyAuth,
		Validate: func(_ context.Context, req *updateReq) error { return req.Body.validate() },
		Handler: func(ctx context.Context, req *updateReq) (*folderRes, error) {
			return h.update(ctx, req.Body.ProjectID, req.FolderID, req.Body.folderBody)
		},
	})
	route.Register(r, route.Route[deleteReq, deletedRes]{
		Method: http.MethodDelete, Path: "/{folderIdOrName}", OperationID: "deleteSecretFolder", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *deleteReq) (*deletedRes, error) {
			return h.delete(ctx, req.Body.ProjectID, req.FolderIDOrName, req.Body.deleteBody)
		},
	})
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listSecretFolders", Tags: tags,
		RateLimit: route.ReadLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			in, err := req.input(req.ProjectID)
			if err != nil {
				return nil, err
			}
			return h.list(ctx, in)
		},
	})
	route.Register(r, route.Route[getReq, detailRes]{
		Method: http.MethodGet, Path: "/{id}", OperationID: "getSecretFolderById", Tags: tags,
		RateLimit: route.ReadLimit, Auth: everyAuth, Handler: h.get,
	})
	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodPost, Path: "/move", OperationID: "moveSecretFolder", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
			return nil, errutil.NotImplemented("Moving folders is not implemented yet")
		},
	})
}

// RegisterV1 mounts the deprecated routes, which name the project workspaceId; the caller
// supplies the /api/v1/folders prefix.
func (h *Handler) RegisterV1(r *route.Router) {
	route.Register(r, route.Route[legacyCreateReq, folderRes]{
		Method: http.MethodPost, Path: "/", Tags: tags, RateLimit: route.SecretsLimit, Auth: everyAuth,
		Validate: func(_ context.Context, req *legacyCreateReq) error { return req.Body.validate() },
		Handler: func(ctx context.Context, req *legacyCreateReq) (*folderRes, error) {
			return h.create(ctx, req.Body.WorkspaceID, req.Body.folderBody)
		},
	})
	route.Register(r, route.Route[batchReq, batchRes]{
		Method: http.MethodPatch, Path: "/batch", Tags: tags, RateLimit: route.SecretsLimit, Auth: everyAuth,
		Validate: func(_ context.Context, req *batchReq) error { return req.Body.validate() },
		Handler:  h.updateBatch,
	})
	route.Register(r, route.Route[legacyUpdateReq, folderRes]{
		Method: http.MethodPatch, Path: "/{folderId}", Tags: tags, RateLimit: route.SecretsLimit, Auth: everyAuth,
		Validate: func(_ context.Context, req *legacyUpdateReq) error { return req.Body.validate() },
		Handler: func(ctx context.Context, req *legacyUpdateReq) (*folderRes, error) {
			return h.update(ctx, req.Body.WorkspaceID, req.FolderID, req.Body.folderBody)
		},
	})
	route.Register(r, route.Route[legacyDeleteReq, deletedRes]{
		Method: http.MethodDelete, Path: "/{folderIdOrName}", Tags: tags, RateLimit: route.SecretsLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *legacyDeleteReq) (*deletedRes, error) {
			return h.delete(ctx, req.Body.WorkspaceID, req.FolderIDOrName, req.Body.deleteBody)
		},
	})
	route.Register(r, route.Route[legacyListReq, listRes]{
		Method: http.MethodGet, Path: "/", Tags: tags, RateLimit: route.ReadLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *legacyListReq) (*listRes, error) {
			in, err := req.input(req.WorkspaceID)
			if err != nil {
				return nil, err
			}
			return h.list(ctx, in)
		},
	})
	route.Register(r, route.Route[getReq, detailRes]{
		Method: http.MethodGet, Path: "/{id}", Tags: tags, RateLimit: route.ReadLimit, Auth: everyAuth, Handler: h.get,
	})
}
