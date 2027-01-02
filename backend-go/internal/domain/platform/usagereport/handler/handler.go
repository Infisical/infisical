// Package handler serves the offline usage report route of the admin API.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/usagereport/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type generateRes struct {
	CSVContent string `json:"csvContent"`
	Signature  string `json:"signature"`
	Filename   string `json:"filename"`
}

// Register mounts the route under /api/v1/admin.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, generateRes]{
		Method:    http.MethodPost,
		Path:      "/usage-report/generate",
		RateLimit: route.WriteLimit,
		Auth:      route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, _ *route.Empty) (*generateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			report, err := h.svc.Generate(ctx, actor)
			if err != nil {
				return nil, err
			}
			return &generateRes{CSVContent: report.CSV(), Signature: report.Signature(), Filename: report.Filename()}, nil
		},
	})
}
