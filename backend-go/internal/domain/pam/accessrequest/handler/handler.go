// Package handler declares PAM's access request routes. The shared approvals service does not yet expose the
// read models these routes need (folder request lists, the approver queue and roster) or PAM's account path
// resolution and break-glass flow, so every route validates its input and answers 501.
// Spec: backend/src/ee/routes/v1/pam-routers/pam-access-request-router.ts.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	pamProject func(http.Handler) http.Handler
}

func New(pamProject func(http.Handler) http.Handler) *Handler {
	return &Handler{pamProject: pamProject}
}

type (
	createReq struct {
		Body struct {
			AccountID            *string `json:"accountId" validate:"omitempty,uuid"`
			Path                 *string `json:"path" validate:"omitempty,min=3,max=1024" doc:"Account path in the format 'folderName/accountName'"`
			Reason               *string `json:"reason" validate:"omitempty,max=500"`
			Duration             string  `json:"duration" validate:"required"`
			AccessType           string  `json:"accessType" validate:"omitempty,oneof=session credential" enum:"session,credential"`
			BreakGlass           *bool   `json:"breakGlass"`
			AutoApprovalInputs   any     `json:"autoApprovalInputs"`
			DeviceVerificationID *string `json:"deviceVerificationId" validate:"omitempty,uuid"`
		}
	}
	listReq struct {
		FolderID string  `query:"folderId" validate:"required,uuid"`
		Status   *string `query:"status"`
		Offset   int     `query:"offset" default:"0" validate:"min=0"`
		Limit    int     `query:"limit" default:"20" validate:"min=1,max=100"`
	}
	pendingReq struct {
		FolderID *string `query:"folderId" validate:"omitempty,uuid"`
	}
	approversReq struct {
		AccountID  string `path:"accountId" validate:"uuid"`
		AccessType string `query:"accessType" default:"session" validate:"oneof=session credential" enum:"session,credential"`
	}
	notImplementedRes struct{}
)

func notImplemented() error {
	return errutil.NotImplemented("PAM access requests are not available yet")
}

func validateCreate(_ context.Context, req *createReq) error {
	if req.Body.AccountID == nil && req.Body.Path == nil {
		return errutil.Invalid("Either 'accountId' or 'path' is required", "")
	}
	return nil
}

// Register mounts the routes under /api/v1/pam/access-requests.
func (h *Handler) Register(r *route.Router) {
	readAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	middleware := []func(http.Handler) http.Handler{h.pamProject}

	route.Register(r, route.Route[createReq, notImplementedRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createPamAccessRequest", Hidden: true,
		Auth:      route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		RateLimit: route.WriteLimit, Middleware: middleware, Validate: validateCreate,
		Handler: func(context.Context, *createReq) (*notImplementedRes, error) { return nil, notImplemented() },
	})
	route.Register(r, route.Route[listReq, notImplementedRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listPamAccessRequests", Hidden: true,
		Auth: readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(context.Context, *listReq) (*notImplementedRes, error) { return nil, notImplemented() },
	})
	route.Register(r, route.Route[pendingReq, notImplementedRes]{
		Method: http.MethodGet, Path: "/pending-my-approval", OperationID: "listPamAccessRequestsPendingMyApproval", Hidden: true,
		Auth: readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(context.Context, *pendingReq) (*notImplementedRes, error) { return nil, notImplemented() },
	})
	route.Register(r, route.Route[pendingReq, notImplementedRes]{
		Method: http.MethodGet, Path: "/pending-my-approval/count", OperationID: "countPamAccessRequestsPendingMyApproval", Hidden: true,
		Auth: readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(context.Context, *pendingReq) (*notImplementedRes, error) { return nil, notImplemented() },
	})
	route.Register(r, route.Route[approversReq, notImplementedRes]{
		Method: http.MethodGet, Path: "/accounts/{accountId}/approvers", OperationID: "listPamAccountApprovers", Hidden: true,
		Auth: readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(context.Context, *approversReq) (*notImplementedRes, error) { return nil, notImplemented() },
	})
}
