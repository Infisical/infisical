// Package handler exposes the user's notification inbox over HTTP.
// Spec: backend/src/domains/platform/in-app-notifications/ce/router/in-app-notifications-router.ts.
package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	"github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	"github.com/infisical/api/internal/domain/platform/inappnotifications/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Telemetry records product analytics events.
type Telemetry interface {
	NotificationUpdated(ctx context.Context, actor *auth.Identity, notificationID uuid.UUID, isRead bool)
}

type Handler struct {
	svc       *service.Service
	telemetry Telemetry
}

func New(svc *service.Service, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, telemetry: telemetry}
}

// Notification is the wire shape (UserNotificationsSchema).
type Notification struct {
	ID        uuid.UUID `json:"id"`
	UserID    string    `json:"userId"`
	OrgID     *string   `json:"orgId"`
	Type      string    `json:"type"`
	Title     string    `json:"title"`
	Body      *string   `json:"body"`
	Link      *string   `json:"link"`
	IsRead    bool      `json:"isRead"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

func toNotification(n *models.Notification) Notification {
	rec := n.Record()
	return Notification{
		ID: rec.ID, UserID: rec.UserID, OrgID: rec.OrgID, Type: string(rec.Type), Title: rec.Title, Body: rec.Body,
		Link: rec.Link, IsRead: rec.IsRead, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
	}
}

type (
	listRes struct {
		Notifications []Notification `json:"notifications"`
	}
	notificationReq struct {
		NotificationID uuid.UUID `path:"notificationId"`
	}
	updateReq struct {
		NotificationID uuid.UUID `path:"notificationId"`
		Body           struct {
			IsRead *bool `json:"isRead" validate:"required"`
		}
	}
	notificationRes struct {
		Notification Notification `json:"notification"`
	}
)

// emptyOK is the 200 with no body Fastify sends when a handler returns nothing.
type emptyOK struct{}

func (emptyOK) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.WriteHeader(http.StatusOK)
	return nil
}

func inboxOwner(actor *auth.Identity) store.InboxScope {
	return store.InboxScope{UserID: actor.ActorID.String(), OrgID: actor.OrgID.String()}
}

// Register mounts the routes; the caller supplies the /api/v1/notifications prefix.
func (h *Handler) Register(r *route.Router) {
	jwt := route.Auth(auth.AuthModeJWT)

	route.Register(r, route.Route[route.Empty, listRes]{
		Method: http.MethodGet, Path: "/user",
		OperationID: "listUserNotifications", RateLimit: route.ReadLimit, Auth: jwt,
		Handler: func(ctx context.Context, _ *route.Empty) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.svc.ListNotifications(ctx, inboxOwner(actor))
			if err != nil {
				return nil, err
			}
			res := &listRes{Notifications: make([]Notification, len(found))}
			for i, n := range found {
				res.Notifications[i] = toNotification(n)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodDelete, Path: "/user",
		OperationID: "deleteUserNotifications", RateLimit: route.WriteLimit, Auth: jwt, Status: http.StatusNoContent,
		Handler: func(ctx context.Context, _ *route.Empty) (*route.Empty, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.DeleteReadNotifications(ctx, inboxOwner(actor)); err != nil {
				return nil, err
			}
			return &route.Empty{}, nil
		},
	})

	route.Register(r, route.Route[notificationReq, notificationRes]{
		Method: http.MethodDelete, Path: "/user/{notificationId}",
		OperationID: "deleteUserNotification", RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *notificationReq) (*notificationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleted, err := h.svc.DeleteNotification(ctx, inboxOwner(actor).UserID, req.NotificationID)
			if err != nil {
				return nil, err
			}
			return &notificationRes{Notification: toNotification(deleted)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, notificationRes]{
		Method: http.MethodPatch, Path: "/user/{notificationId}",
		OperationID: "updateUserNotification", RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *updateReq) (*notificationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			isRead := *req.Body.IsRead
			updated, err := h.svc.ChangeReadState(ctx, inboxOwner(actor).UserID, req.NotificationID, isRead)
			if err != nil {
				return nil, err
			}
			h.telemetry.NotificationUpdated(ctx, actor, req.NotificationID, isRead)
			return &notificationRes{Notification: toNotification(updated)}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, emptyOK]{
		Method: http.MethodPost, Path: "/user/mark-as-read",
		OperationID: "markUserNotificationsAsRead", RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, _ *route.Empty) (*emptyOK, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.MarkAllAsRead(ctx, inboxOwner(actor)); err != nil {
				return nil, err
			}
			return &emptyOK{}, nil
		},
	})
}
