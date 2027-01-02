// Package handler serves /api/v1/pam/device-verifications.
package handler

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/deviceposture/models"
	"github.com/infisical/api/internal/domain/pam/deviceposture/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type verificationWire struct {
	ID     uuid.UUID     `json:"id"`
	Status models.Status `json:"status" enum:"pending,passed,failed,error,expired"`
	// Message is omitted while the verification is pending and null when a finished one has none.
	Message         json.RawMessage `json:"message,omitempty"`
	ValidForSeconds *int            `json:"validForSeconds,omitempty"`
}

type verificationRes struct {
	Verification verificationWire `json:"verification"`
}

type getReq struct {
	VerificationID uuid.UUID `path:"verificationId"`
}

type notPorted struct{}

func toWire(v *models.View) verificationWire {
	w := verificationWire{ID: v.ID, Status: v.Status, ValidForSeconds: v.ValidForSeconds}
	if v.ShowsMessage {
		w.Message, _ = json.Marshal(v.Message)
	}
	return w
}

func (h *Handler) Register(r *route.Router) {
	authJWT := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)

	for _, u := range []struct {
		method, path, operationID string
		limit                     route.RateLimit
	}{
		{http.MethodPost, "/", "createPamDeviceVerification", route.WriteLimit},
		{http.MethodPost, "/check", "checkPamDevice", ratelimit.PamDeviceCheckLimit},
		{http.MethodPost, "/complete", "completePamDeviceVerification", ratelimit.PamDeviceCheckLimit},
	} {
		route.Register(r, route.Route[route.Empty, notPorted]{
			Method: u.method, Path: u.path, OperationID: u.operationID, RateLimit: u.limit, Auth: authJWT,
			Handler: func(context.Context, *route.Empty) (*notPorted, error) {
				return nil, errutil.NotImplemented("PAM device verification is not supported in this version")
			},
		})
	}

	route.Register(r, route.Route[getReq, verificationRes]{
		Method: http.MethodGet, Path: "/{verificationId}", OperationID: "getPamDeviceVerification",
		Description: "Get the status of a device verification the caller started.", RateLimit: route.ReadLimit, Auth: authJWT,
		Handler: func(ctx context.Context, req *getReq) (*verificationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.GetVerification(ctx, actor, req.VerificationID)
			if err != nil {
				return nil, err
			}
			return &verificationRes{Verification: toWire(v)}, nil
		},
	})
}
