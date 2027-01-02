package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type delegatedOption struct {
	Name       string                     `json:"name" doc:"The display name of the delegated approval system."`
	Type       models.DelegatedPolicyType `json:"type" enum:"servicenow" doc:"The value to send as delegatedApproval.type when creating or updating a policy."`
	Connection string                     `json:"connection" doc:"The App Connection type that delegatedApproval.connectionId must reference."`
}

type delegatedOptionsRes struct {
	DelegatedApprovalOptions []delegatedOption `json:"delegatedApprovalOptions"`
}

type callbackReq struct {
	Token *string `header:"infisical-approval-token" doc:"The callback token Infisical issued when it sent the request."`
	Body  struct {
		Version int    `json:"version" validate:"eq=1" doc:"The callback contract version."`
		Event   string `json:"event" validate:"required,oneof=secrets_management.access_request" enum:"secrets_management.access_request" doc:"The event Infisical named when it created the request, returned unchanged."`
		Details struct {
			ExternalID string `json:"externalId" validate:"required" doc:"The delegated approval system's record ID for the request."`
		} `json:"details" validate:"required"`
	}
}

type callbackRes struct {
	Message string `json:"message"`
}

const maxExternalIDLength = 255

// RegisterDelegated mounts the delegated approval routes; the caller supplies the /api/v1/delegated-approvals
// prefix.
func (h *Handler) RegisterDelegated(r *route.Router) {
	route.Register(r, route.Route[route.Empty, delegatedOptionsRes]{
		Method: http.MethodGet, Path: "/options", OperationID: "listDelegatedApprovalOptions",
		Description: "List the delegated approval systems that approval policies can hand their requests to.",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(context.Context, *route.Empty) (*delegatedOptionsRes, error) {
			options := h.svc.DelegatedApprovalOptions()
			res := &delegatedOptionsRes{DelegatedApprovalOptions: make([]delegatedOption, len(options))}
			for i, o := range options {
				res.DelegatedApprovalOptions[i] = delegatedOption{Name: o.Name, Type: o.Type, Connection: o.Connection}
			}
			return res, nil
		},
	})

	// Deliberately unauthenticated: the caller is the delegated approval system, which holds no Infisical
	// identity. The per-request token in the header is the credential, checked by the service.
	route.Register(r, route.Route[callbackReq, callbackRes]{
		Method: http.MethodPost, Path: "/callback", OperationID: "handleDelegatedApprovalCallback", Hidden: true,
		Description: "Receive a decision notification from a delegated approval system.",
		RateLimit:   ratelimit.ExternalInboundCallbackLimit,
		Validate: func(_ context.Context, req *callbackReq) error {
			if req.Token != nil {
				trimmed := strings.TrimSpace(*req.Token)
				if len(trimmed) > service.DelegatedCallbackTokenMaxLength {
					return errutil.Invalid("String must contain at most 256 character(s)", "infisical-approval-token")
				}
				req.Token = &trimmed
			}
			req.Body.Details.ExternalID = strings.TrimSpace(req.Body.Details.ExternalID)
			switch n := len([]rune(req.Body.Details.ExternalID)); {
			case n < 1:
				return errutil.Invalid("String must contain at least 1 character(s)", "details", "externalId")
			case n > maxExternalIDLength:
				return errutil.Invalid("String must contain at most 255 character(s)", "details", "externalId")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *callbackReq) (*callbackRes, error) {
			var token *string
			if req.Token != nil && *req.Token != "" {
				token = req.Token
			}
			err := h.svc.HandleDelegatedCallback(ctx, service.DelegatedCallback{
				Token: token, Event: models.DelegatedCallbackEvent(req.Body.Event), ExternalID: req.Body.Details.ExternalID,
			})
			if err != nil {
				return nil, err
			}
			return &callbackRes{Message: "Callback accepted. Infisical will read the decision from the delegated approval system."}, nil
		},
	})
}
