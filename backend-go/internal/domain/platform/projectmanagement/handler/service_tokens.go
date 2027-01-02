package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type serviceTokensReq struct {
	ProjectID string `path:"projectId"`
}

// serviceToken is sanitizedServiceTokenSchema.
type serviceToken struct {
	ID                     string          `json:"id"`
	Name                   string          `json:"name"`
	Scopes                 json.RawMessage `json:"scopes,omitempty"`
	Permissions            []string        `json:"permissions"`
	LastUsed               *time.Time      `json:"lastUsed"`
	ExpiresAt              *time.Time      `json:"expiresAt"`
	CreatedAt              time.Time       `json:"createdAt"`
	UpdatedAt              time.Time       `json:"updatedAt"`
	CreatedBy              string          `json:"createdBy"`
	ProjectID              string          `json:"projectId"`
	ExpiryNotificationSent *bool           `json:"expiryNotificationSent"`
}

type serviceTokensRes struct {
	ServiceTokenData []serviceToken `json:"serviceTokenData"`
}

func (h *Handler) registerServiceTokens(r *route.Router) {
	route.Register(r, route.Route[serviceTokensReq, serviceTokensRes]{
		Method:      http.MethodGet,
		Path:        "/{projectId}/service-token-data",
		OperationID: "listProjectServiceTokens",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *serviceTokensReq) (*serviceTokensRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			tokens, err := h.svc.ListServiceTokens(ctx, actor, strings.TrimSpace(req.ProjectID))
			if err != nil {
				return nil, err
			}
			res := &serviceTokensRes{ServiceTokenData: make([]serviceToken, 0, len(tokens))}
			for _, t := range tokens {
				res.ServiceTokenData = append(res.ServiceTokenData, serviceToken(t))
			}
			return res, nil
		},
	})
}
