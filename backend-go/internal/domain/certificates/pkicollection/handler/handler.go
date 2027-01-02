// Package handler declares the PKI collection routes, served only under the deprecated /api/v1/pki prefix.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	cmihandler "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/handler"
	"github.com/infisical/api/internal/domain/certificates/pkicollection/models"
	"github.com/infisical/api/internal/domain/certificates/pkicollection/service"
	"github.com/infisical/api/internal/domain/certificates/pkicollection/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event) error
}

type Handler struct {
	svc      *service.Service
	projects cmihandler.Resolver
	audit    AuditLog
}

func New(svc *service.Service, projects cmihandler.Resolver, audit AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: audit}
}

var tags = []string{"PKI Certificate Collections"}

var authModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

type collectionRes struct {
	ID          string    `json:"id"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
	ProjectID   string    `json:"projectId"`
	Name        string    `json:"name"`
	Description string    `json:"description"`
}

func collectionOf(c *models.Collection) *collectionRes {
	return &collectionRes{
		ID: c.ID().String(), CreatedAt: c.CreatedAt(), UpdatedAt: c.UpdatedAt(),
		ProjectID: c.ProjectID(), Name: c.Name(), Description: c.Description(),
	}
}

type itemRes struct {
	ID              string    `json:"id"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
	PkiCollectionID string    `json:"pkiCollectionId"`
	Type            string    `json:"type"`
	ItemID          string    `json:"itemId"`
}

func itemOf(i *models.Item) *itemRes {
	return &itemRes{
		ID: i.ID().String(), CreatedAt: i.CreatedAt(), UpdatedAt: i.UpdatedAt(),
		PkiCollectionID: i.CollectionID().String(), Type: string(i.Type()), ItemID: i.ItemID().String(),
	}
}

type listedItemRes struct {
	itemRes
	NotBefore    *time.Time `json:"notBefore"`
	NotAfter     *time.Time `json:"notAfter"`
	FriendlyName string     `json:"friendlyName"`
}

type collectionPath struct {
	CollectionID string `path:"collectionId"`
}

type createReq struct {
	Body struct {
		ProjectID   *string `json:"projectId" validate:"required"`
		Name        *string `json:"name" validate:"required"`
		Description *string `json:"description"`
	}
}

type updateReq struct {
	CollectionID string `path:"collectionId"`
	Body         struct {
		Name        *string `json:"name"`
		Description *string `json:"description"`
	}
}

type listItemsReq struct {
	CollectionID string  `path:"collectionId"`
	Type         *string `query:"type" validate:"omitempty,oneof=certificate ca" enum:"certificate,ca"`
	Offset       int     `query:"offset" default:"0" validate:"min=0,max=100"`
	Limit        int     `query:"limit" default:"25" validate:"min=1,max=100"`
}

type listItemsRes struct {
	CollectionItems []listedItemRes `json:"collectionItems"`
	TotalCount      int             `json:"totalCount"`
}

type addItemReq struct {
	CollectionID string `path:"collectionId"`
	Body         struct {
		Type   string  `json:"type" validate:"required,oneof=certificate ca" enum:"certificate,ca"`
		ItemID *string `json:"itemId" validate:"required"`
	}
}

type removeItemReq struct {
	CollectionID     string `path:"collectionId"`
	CollectionItemID string `path:"collectionItemId"`
}

func trimmed(value *string) *string {
	if value == nil {
		return nil
	}
	t := strings.TrimSpace(*value)
	return &t
}

// actorIn resolves the active Certificate Manager project first, as the TS preValidation hook does for every
// /api/v1/pki route; the collection routes still act on the collection's own project.
func (h *Handler) actorIn(ctx context.Context, explicitProjectID string) (*auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := cmihandler.ActiveProject(ctx, h.projects, actor, explicitProjectID); err != nil {
		return nil, err
	}
	return actor, nil
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, eventType auditlog.EventType, metadata any) error {
	return h.audit.Record(ctx, actor, projectID, auditlog.Event{Type: eventType, Metadata: metadata})
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[createReq, collectionRes]{
		Method: http.MethodPost, Path: "/collections", Description: "Create PKI collection",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *createReq) (*collectionRes, error) {
			projectID := strings.TrimSpace(*req.Body.ProjectID)
			actor, err := h.actorIn(ctx, projectID)
			if err != nil {
				return nil, err
			}
			description := ""
			if req.Body.Description != nil {
				description = strings.TrimSpace(*req.Body.Description)
			}
			c, err := h.svc.Create(ctx, actor, projectID, strings.TrimSpace(*req.Body.Name), description)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, c.ProjectID(), auditlog.EventTypeCreatePkiCollection,
				map[string]any{"pkiCollectionId": c.ID().String(), "name": c.Name()}); err != nil {
				return nil, err
			}
			return collectionOf(c), nil
		},
	})

	route.Register(r, route.Route[collectionPath, collectionRes]{
		Method: http.MethodGet, Path: "/collections/{collectionId}", OperationID: "getPkiCollection", Description: "Get PKI collection",
		Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *collectionPath) (*collectionRes, error) {
			actor, err := h.actorIn(ctx, "")
			if err != nil {
				return nil, err
			}
			c, err := h.svc.Get(ctx, actor, req.CollectionID)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, c.ProjectID(), auditlog.EventTypeGetPkiCollection,
				map[string]any{"pkiCollectionId": c.ID().String()}); err != nil {
				return nil, err
			}
			return collectionOf(c), nil
		},
	})

	route.Register(r, route.Route[updateReq, collectionRes]{
		Method: http.MethodPatch, Path: "/collections/{collectionId}", OperationID: "updatePkiCollection", Description: "Update PKI collection",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *updateReq) (*collectionRes, error) {
			actor, err := h.actorIn(ctx, "")
			if err != nil {
				return nil, err
			}
			c, err := h.svc.Update(ctx, actor, req.CollectionID, trimmed(req.Body.Name), trimmed(req.Body.Description))
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, c.ProjectID(), auditlog.EventTypeUpdatePkiCollection,
				map[string]any{"pkiCollectionId": c.ID().String(), "name": c.Name()}); err != nil {
				return nil, err
			}
			return collectionOf(c), nil
		},
	})

	route.Register(r, route.Route[collectionPath, collectionRes]{
		Method: http.MethodDelete, Path: "/collections/{collectionId}", OperationID: "deletePkiCollection", Description: "Delete PKI collection",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *collectionPath) (*collectionRes, error) {
			actor, err := h.actorIn(ctx, "")
			if err != nil {
				return nil, err
			}
			c, err := h.svc.Delete(ctx, actor, req.CollectionID)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, c.ProjectID(), auditlog.EventTypeDeletePkiCollection,
				map[string]any{"pkiCollectionId": c.ID().String()}); err != nil {
				return nil, err
			}
			return collectionOf(c), nil
		},
	})

	// The TS route uses the write limit for this read.
	route.Register(r, route.Route[listItemsReq, listItemsRes]{
		Method: http.MethodGet, Path: "/collections/{collectionId}/items", OperationID: "listPkiCollectionItems", Description: "Get items in PKI collection",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *listItemsReq) (*listItemsRes, error) {
			actor, err := h.actorIn(ctx, "")
			if err != nil {
				return nil, err
			}
			filter := store.ItemFilter{Offset: req.Offset, Limit: req.Limit}
			if req.Type != nil {
				t := models.ItemType(*req.Type)
				filter.Type = &t
			}
			page, err := h.svc.ListItems(ctx, actor, req.CollectionID, filter)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, page.Collection.ProjectID(), auditlog.EventTypeGetPkiCollectionItems,
				map[string]any{"pkiCollectionId": page.Collection.ID().String()}); err != nil {
				return nil, err
			}
			res := &listItemsRes{CollectionItems: make([]listedItemRes, 0, len(page.Items)), TotalCount: page.TotalCount}
			for _, li := range page.Items {
				row := listedItemRes{itemRes: *itemOf(li.Item), NotBefore: li.NotBefore, NotAfter: li.NotAfter}
				if li.FriendlyName != nil {
					row.FriendlyName = *li.FriendlyName
				}
				res.CollectionItems = append(res.CollectionItems, row)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[addItemReq, itemRes]{
		Method: http.MethodPost, Path: "/collections/{collectionId}/items", OperationID: "addItemToPkiCollection", Description: "Add item to PKI collection",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *addItemReq) (*itemRes, error) {
			actor, err := h.actorIn(ctx, "")
			if err != nil {
				return nil, err
			}
			c, item, err := h.svc.AddItem(ctx, actor, req.CollectionID, models.ItemType(req.Body.Type), strings.TrimSpace(*req.Body.ItemID))
			if err != nil {
				return nil, err
			}
			res := itemOf(item)
			if err := h.record(ctx, actor, c.ProjectID(), auditlog.EventTypeAddPkiCollectionItem, map[string]any{
				"pkiCollectionId": c.ID().String(), "pkiCollectionItemId": res.ID, "type": res.Type, "itemId": res.ItemID,
			}); err != nil {
				return nil, err
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[removeItemReq, itemRes]{
		Method: http.MethodDelete, Path: "/collections/{collectionId}/items/{collectionItemId}", OperationID: "removeItemFromPkiCollection",
		Description: "Remove item from PKI collection", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *removeItemReq) (*itemRes, error) {
			actor, err := h.actorIn(ctx, "")
			if err != nil {
				return nil, err
			}
			c, item, err := h.svc.RemoveItem(ctx, actor, req.CollectionID, req.CollectionItemID)
			if err != nil {
				return nil, err
			}
			res := itemOf(item)
			if err := h.record(ctx, actor, c.ProjectID(), auditlog.EventTypeDeletePkiCollectionItem,
				map[string]any{"pkiCollectionId": c.ID().String(), "pkiCollectionItemId": res.ID}); err != nil {
				return nil, err
			}
			return res, nil
		},
	})
}
