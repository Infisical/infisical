// Package handler exposes user actions over HTTP.
// Spec: registerUserActionRouter in backend/src/domains/platform/user-accounts/ce/router/user-router.ts.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/useraction/models"
	"github.com/infisical/api/internal/domain/platform/useraction/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type (
	userAction struct {
		ID        string    `json:"id"`
		Action    string    `json:"action"`
		CreatedAt time.Time `json:"createdAt"`
		UpdatedAt time.Time `json:"updatedAt"`
		UserID    string    `json:"userId"`
	}

	recordReq struct {
		Body struct {
			Action *string `json:"action" validate:"required"`
		}
	}
	recordRes struct {
		Message    string     `json:"message"`
		UserAction userAction `json:"userAction"`
	}

	findReq struct {
		Action *string `query:"action" validate:"required"`
	}
	// No record leaves the key out, as clients have always received it.
	findRes struct {
		UserAction *userAction `json:"userAction,omitempty"`
	}
)

func toWire(a *models.UserAction) userAction {
	return userAction{ID: a.ID, Action: a.Action, CreatedAt: a.CreatedAt, UpdatedAt: a.UpdatedAt, UserID: a.UserID}
}

// Register mounts the routes; the caller supplies the /api/v1/user-action prefix.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[recordReq, recordRes]{
		Method: http.MethodPost, Path: "/",
		OperationID: "createUserAction", Hidden: true, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *recordReq) (*recordRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			recorded, err := h.svc.RecordAction(ctx, actor.ActorID.String(), strings.TrimSpace(*req.Body.Action))
			if err != nil {
				return nil, err
			}
			return &recordRes{Message: "Successfully recorded user action", UserAction: toWire(recorded)}, nil
		},
	})

	route.Register(r, route.Route[findReq, findRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "getUserAction", Hidden: true, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *findReq) (*findRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.svc.FindAction(ctx, actor.ActorID.String(), strings.TrimSpace(*req.Action))
			if err != nil {
				return nil, err
			}
			if found == nil {
				return &findRes{}, nil
			}
			wire := toWire(found)
			return &findRes{UserAction: &wire}, nil
		},
	})
}
