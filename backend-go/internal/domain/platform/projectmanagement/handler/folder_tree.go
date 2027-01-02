package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type folderTreeReq struct {
	ProjectID   string  `path:"projectId"`
	Environment *string `query:"environment" doc:"The slug of the environment to list folders from."`
}

type folderTreeFolder struct {
	ID                 string     `json:"id"`
	Name               string     `json:"name"`
	Version            *int       `json:"version"`
	CreatedAt          time.Time  `json:"createdAt"`
	UpdatedAt          time.Time  `json:"updatedAt"`
	EnvID              string     `json:"envId"`
	ParentID           *string    `json:"parentId"`
	IsReserved         *bool      `json:"isReserved"`
	Description        *string    `json:"description"`
	LastSecretModified *time.Time `json:"lastSecretModified"`
	Path               string     `json:"path"`
}

type folderTreeEnvironment struct {
	ID                  string             `json:"id"`
	Name                string             `json:"name"`
	Slug                string             `json:"slug"`
	Position            int                `json:"position"`
	ProjectID           string             `json:"projectId"`
	CreatedAt           time.Time          `json:"createdAt"`
	UpdatedAt           time.Time          `json:"updatedAt"`
	DeleteAfter         *time.Time         `json:"deleteAfter"`
	SoftDeletedAt       *time.Time         `json:"softDeletedAt"`
	DeletedByUserID     *uuid.UUID         `json:"deletedByUserId"`
	DeletedByIdentityID *uuid.UUID         `json:"deletedByIdentityId"`
	Folders             []folderTreeFolder `json:"folders"`
}

type folderTreeRes map[string]folderTreeEnvironment

func (h *Handler) registerFolderTree(r *route.Router) {
	route.Register(r, route.Route[folderTreeReq, folderTreeRes]{
		Method:      http.MethodGet,
		Path:        "/{projectId}/environment-folder-tree",
		OperationID: "getProjectEnvironmentFolderTree",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *folderTreeReq) error {
			return validateSlug(req.Environment, 1, "environment", "Environment slug")
		},
		Handler: func(ctx context.Context, req *folderTreeReq) (*folderTreeRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			tree, err := h.svc.EnvironmentFolderTree(ctx, actor, strings.TrimSpace(req.ProjectID), req.Environment)
			if err != nil {
				return nil, err
			}
			res := make(folderTreeRes, len(tree))
			for slug, e := range tree {
				folders := make([]folderTreeFolder, 0, len(e.Folders))
				for _, f := range e.Folders {
					folders = append(folders, folderTreeFolder(f))
				}
				res[slug] = folderTreeEnvironment{
					ID: e.ID, Name: e.Name, Slug: e.Slug, Position: e.Position, ProjectID: e.ProjectID,
					CreatedAt: e.CreatedAt, UpdatedAt: e.UpdatedAt, DeleteAfter: e.DeleteAfter, SoftDeletedAt: e.SoftDeletedAt,
					DeletedByUserID: e.DeletedByUserID, DeletedByIdentityID: e.DeletedByIdentityID, Folders: folders,
				}
			}
			return &res, nil
		},
	})
}
