// Package handler exposes secret tags over HTTP.
// Spec: backend/src/server/routes/v1/secret-tag-router.ts.
package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

// Tag is the wire shape (SecretTagsSchema).
type Tag struct {
	ID                 uuid.UUID  `json:"id"`
	Slug               string     `json:"slug"`
	Color              *string    `json:"color"`
	CreatedAt          time.Time  `json:"createdAt"`
	UpdatedAt          time.Time  `json:"updatedAt"`
	CreatedBy          *uuid.UUID `json:"createdBy"`
	ProjectID          string     `json:"projectId"`
	CreatedByActorType string     `json:"createdByActorType"`
}

// NamedTag adds `name`, kept for Terraform backward compatibility.
type NamedTag struct {
	Tag
	Name string `json:"name"`
}

func toTag(tag *models.Tag) Tag {
	t := tag.Record()
	return Tag{
		ID: t.ID, Slug: t.Slug, Color: t.Color, CreatedAt: t.CreatedAt, UpdatedAt: t.UpdatedAt,
		CreatedBy: t.CreatedBy, ProjectID: t.ProjectID, CreatedByActorType: t.CreatedByActorType,
	}
}

type (
	listReq struct {
		ProjectID string `path:"projectId" doc:"The ID of the project to list tags from."`
	}
	listRes struct {
		Tags []Tag `json:"tags"`
	}

	getByIDReq struct {
		ProjectID string    `path:"projectId"`
		TagID     uuid.UUID `path:"tagId" doc:"The ID of the tag to get details"`
	}
	getBySlugReq struct {
		ProjectID string `path:"projectId"`
		TagSlug   string `path:"tagSlug" doc:"The slug of the tag to get details"`
	}
	namedTagRes struct {
		Tag NamedTag `json:"tag"`
	}

	createReq struct {
		ProjectID string `path:"projectId"`
		Body      struct {
			Slug  string `json:"slug" validate:"required,max=64" doc:"The slug of the tag to create."`
			Color string `json:"color" doc:"The color of the tag to create."`
		}
	}
	updateReq struct {
		ProjectID string    `path:"projectId"`
		TagID     uuid.UUID `path:"tagId"`
		Body      struct {
			Slug  *string `json:"slug" validate:"omitempty,max=64" doc:"The slug of the tag to update."`
			Color *string `json:"color" doc:"The color of the tag to update."`
		}
	}
	deleteReq struct {
		ProjectID string    `path:"projectId"`
		TagID     uuid.UUID `path:"tagId"`
	}
	tagRes struct {
		Tag Tag `json:"tag"`
	}
)

// Register mounts the routes; the caller supplies the /api/v1/projects prefix.
func (h *Handler) Register(r *route.Router) {
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"Folders"}

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/{projectId}/tags",
		OperationID: "listSecretTags", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.svc.List(ctx, actor, req.ProjectID)
			if err != nil {
				return nil, err
			}
			res := &listRes{Tags: make([]Tag, len(found))}
			for i, t := range found {
				res.Tags[i] = toTag(t)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[getByIDReq, namedTagRes]{
		Method: http.MethodGet, Path: "/{projectId}/tags/{tagId}",
		OperationID: "getSecretTagById", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *getByIDReq) (*namedTagRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			t, err := h.svc.GetByID(ctx, actor, req.TagID)
			if err != nil {
				return nil, err
			}
			return &namedTagRes{Tag: NamedTag{Tag: toTag(t), Name: t.Slug()}}, nil
		},
	})

	route.Register(r, route.Route[getBySlugReq, namedTagRes]{
		Method: http.MethodGet, Path: "/{projectId}/tags/slug/{tagSlug}",
		OperationID: "getSecretTagBySlug", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *getBySlugReq) (*namedTagRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			t, err := h.svc.GetBySlug(ctx, actor, req.ProjectID, req.TagSlug)
			if err != nil {
				return nil, err
			}
			return &namedTagRes{Tag: NamedTag{Tag: toTag(t), Name: t.Slug()}}, nil
		},
	})

	route.Register(r, route.Route[createReq, tagRes]{
		Method: http.MethodPost, Path: "/{projectId}/tags",
		OperationID: "createSecretTag", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *createReq) (*tagRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			t, err := h.svc.Create(ctx, actor, service.CreateInput{ProjectID: req.ProjectID, Slug: req.Body.Slug, Color: req.Body.Color})
			if err != nil {
				return nil, err
			}
			return &tagRes{Tag: toTag(t)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, tagRes]{
		Method: http.MethodPatch, Path: "/{projectId}/tags/{tagId}",
		OperationID: "updateSecretTag", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *updateReq) (*tagRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			t, err := h.svc.Update(ctx, actor, service.UpdateInput{ID: req.TagID, Slug: req.Body.Slug, Color: req.Body.Color})
			if err != nil {
				return nil, err
			}
			return &tagRes{Tag: toTag(t)}, nil
		},
	})

	route.Register(r, route.Route[deleteReq, tagRes]{
		Method: http.MethodDelete, Path: "/{projectId}/tags/{tagId}",
		OperationID: "deleteSecretTag", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *deleteReq) (*tagRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			t, err := h.svc.Delete(ctx, actor, req.TagID)
			if err != nil {
				return nil, err
			}
			return &tagRes{Tag: toTag(t)}, nil
		},
	})
}
