package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Audit interface {
	Record(context.Context, *auth.Identity, *auditlog.RecordInput)
}

type Handler struct {
	service *service.Service
	audit   Audit
}

func New(svc *service.Service, audit Audit) *Handler { return &Handler{service: svc, audit: audit} }

type pendingRequest struct {
	ProjectID string    `json:"projectId"`
	CreatedAt time.Time `json:"createdAt"`
}

type listPendingRes struct {
	Requests []pendingRequest `json:"requests"`
}

type requestAccessReq struct {
	ProjectID string `path:"projectId"`
	Body      struct {
		Comment *string `json:"comment" validate:"omitempty,max=2500"`
	}
}

type messageRes struct {
	Message string `json:"message"`
}

// Register mounts the routes under /api/v1/projects.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, listPendingRes]{
		Method:      http.MethodGet,
		Path:        "/me/project-access-requests",
		OperationID: "getMyPendingProjectAccessRequests",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, _ *route.Empty) (*listPendingRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			pending, err := h.service.ListMyPending(ctx, actor)
			if err != nil {
				return nil, err
			}
			res := &listPendingRes{Requests: make([]pendingRequest, 0, len(pending))}
			for _, p := range pending {
				res.Requests = append(res.Requests, pendingRequest{ProjectID: p.ProjectID, CreatedAt: p.CreatedAt})
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[requestAccessReq, messageRes]{
		Method:      http.MethodPost,
		Path:        "/{projectId}/project-access",
		OperationID: "requestProjectAccess",
		RateLimit:   ratelimit.RequestAccessLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *requestAccessReq) error {
			if req.Body.Comment != nil && strings.Contains(*req.Body.Comment, "\x00") {
				return errutil.Invalid("Comment cannot contain null characters", "comment")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *requestAccessReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID := strings.TrimSpace(req.ProjectID)
			var comment string
			if req.Body.Comment != nil {
				comment = *req.Body.Comment
			}
			requester, err := h.service.RequestAccess(ctx, actor, projectID, comment)
			if err != nil {
				return nil, err
			}
			if actor.Actor == auth.ActorTypeUser {
				email := requester.Username
				if requester.Email != nil && *requester.Email != "" {
					email = *requester.Email
				}
				h.audit.Record(ctx, actor, &auditlog.RecordInput{
					ProjectID: projectID,
					Event: auditlog.Event{
						Type: auditlog.EventTypeProjectAccessRequest,
						Metadata: auditlog.ProjectAccessRequestEventMetadata{
							ProjectID: projectID, RequesterEmail: email, RequesterID: actor.ActorID.String(),
						},
					},
				})
			}
			return &messageRes{Message: "Project access request has been send to project admins"}, nil
		},
	})
}
