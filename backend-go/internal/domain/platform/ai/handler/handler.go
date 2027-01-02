// Package handler exposes the organization's AI model choice over HTTP.
// Spec: backend/src/domains/platform/ai/ce/router/org-ai-config-router.ts.
package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/ai/models"
	"github.com/infisical/api/internal/domain/platform/ai/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Audit records the update-org-ai-config event; config is nil when AI was turned off.
type Audit interface {
	RecordUpdate(ctx context.Context, actor *auth.Identity, config *models.OrgAiConfig) error
}

type Handler struct {
	svc   *service.OrgAiConfig
	audit Audit
}

func New(svc *service.OrgAiConfig, audit Audit) *Handler { return &Handler{svc: svc, audit: audit} }

type AiConfig struct {
	ConnectionID   string `json:"connectionId" doc:"The ID of the organization-level Anthropic App Connection the AI model runs on."`
	ConnectionName string `json:"connectionName" doc:"The name of the App Connection."`
	Model          string `json:"model" doc:"The ID of the Anthropic model AI features use."`
}

type (
	getReq struct{}
	putReq struct {
		Body struct {
			ConnectionID *uuid.UUID `json:"connectionId" doc:"The ID of the organization-level Anthropic App Connection the AI model runs on."`
			Model        *string    `json:"model" doc:"The ID of the Anthropic model AI features use."`
		}
	}
	aiConfigRes struct {
		AiConfig *AiConfig `json:"aiConfig"`
	}
)

func toResponse(config *models.OrgAiConfig) *aiConfigRes {
	if config == nil {
		return &aiConfigRes{}
	}
	return &aiConfigRes{AiConfig: &AiConfig{ConnectionID: config.ConnectionID, ConnectionName: config.ConnectionName, Model: config.Model}}
}

var modelPattern = regexp.MustCompile(`^[a-zA-Z0-9._:@-]+$`)

// updateInput applies the body schema: a trimmed model of 1 to 128 characters from the allowed set,
// required when a connection is chosen.
func updateInput(req *putReq) (service.UpdateInput, error) {
	var in service.UpdateInput
	if req.Body.Model != nil {
		in.Model = strings.TrimSpace(*req.Body.Model)
		switch length := len(utf16.Encode([]rune(in.Model))); {
		case length < 1:
			return in, errutil.Invalid("String must contain at least 1 character(s)", "model")
		case length > 128:
			return in, errutil.Invalid("String must contain at most 128 character(s)", "model")
		case !modelPattern.MatchString(in.Model):
			return in, errutil.Invalid("Model IDs can only contain letters, numbers and . _ : @ -", "model")
		}
	}
	if req.Body.ConnectionID != nil {
		in.ConnectionID = req.Body.ConnectionID.String()
		if in.Model == "" {
			return in, errutil.Invalid("Choose a model for the AI connection", "model")
		}
	}
	return in, nil
}

// Register mounts the routes; the caller supplies the /api/v1/organization prefix.
func (h *Handler) Register(r *route.Router) {
	jwt := route.Auth(auth.AuthModeJWT)

	route.Register(r, route.Route[getReq, aiConfigRes]{
		Method: http.MethodGet, Path: "/ai-config",
		OperationID: "getOrganizationAiConfig", RateLimit: route.ReadLimit, Auth: jwt,
		Handler: func(ctx context.Context, _ *getReq) (*aiConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.Get(ctx, actor)
			if err != nil {
				return nil, err
			}
			return toResponse(config), nil
		},
	})

	route.Register(r, route.Route[putReq, aiConfigRes]{
		Method: http.MethodPut, Path: "/ai-config",
		OperationID: "updateOrganizationAiConfig", RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *putReq) (*aiConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in, err := updateInput(req)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.Update(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			if err := h.audit.RecordUpdate(ctx, actor, config); err != nil {
				return nil, err
			}
			return toResponse(config), nil
		},
	})
}
