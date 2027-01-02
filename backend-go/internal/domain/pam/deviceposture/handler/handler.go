// Package handler serves /api/v1/pam/device-verifications.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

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

type createReq struct {
	Body struct {
		AccountID  uuid.UUID `json:"accountId" validate:"required"`
		AccessType *string   `json:"accessType" validate:"omitempty,oneof=session credential" enum:"session,credential"`
		ForRequest *bool     `json:"forRequest" doc:"Check the device for a new access request, which isn't limited to the device an earlier grant was approved for."`
	}
}

type ticketWire struct {
	ID        uuid.UUID `json:"id"`
	Code      string    `json:"code"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type ticketRes struct {
	Verification ticketWire `json:"verification"`
}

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

	route.Register(r, route.Route[createReq, ticketRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createPamDeviceVerification",
		Description: "Start a device check in the browser. Returns a code the user completes with `infisical pam verify-device <code>` on the device being checked.",
		RateLimit:   route.WriteLimit, Auth: authJWT,
		Handler: func(ctx context.Context, req *createReq) (*ticketRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			accessType := models.AccessSession
			if req.Body.AccessType != nil {
				accessType = models.AccessType(*req.Body.AccessType)
			}
			v, err := h.svc.CreateVerification(ctx, actor, req.Body.AccountID, accessType, req.Body.ForRequest != nil && *req.Body.ForRequest)
			if err != nil {
				return nil, err
			}
			return &ticketRes{Verification: ticketWire{ID: v.ID(), Code: v.Code(), ExpiresAt: v.ExpiresAt()}}, nil
		},
	})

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
