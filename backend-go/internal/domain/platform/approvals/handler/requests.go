package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"time"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

const (
	AuditRequestList       AuditAction = "request-list"
	AuditRequestCreate     AuditAction = "request-create"
	AuditRequestGet        AuditAction = "request-get"
	AuditRequestApprove    AuditAction = "request-approve"
	AuditRequestBreakGlass AuditAction = "request-break-glass"
	AuditRequestReject     AuditAction = "request-reject"
	AuditRequestCancel     AuditAction = "request-cancel"
)

var (
	approvalTags   = []string{"Approval Policies"}
	approvalRead   = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	approvalManage = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
)

type scopeQuery struct {
	PolicyType string             `path:"policyType"`
	Scope      models.PolicyScope `query:"scope" validate:"required,oneof=project pki-application pki-signer pam-folder"`
	ID         string             `query:"id" validate:"required,uuid"`
}

func (q *scopeQuery) input() service.ScopeInput {
	return service.ScopeInput{Scope: q.Scope, ScopeID: q.ID}
}

type requestIDReq struct {
	PolicyType string `path:"policyType"`
	RequestID  string `path:"requestId" validate:"uuid"`
}

type createRequestReq struct {
	PolicyType string `path:"policyType"`
	Body       struct {
		Scope              models.PolicyScope `json:"scope"`
		ScopeID            string             `json:"scopeId"`
		RequestData        json.RawMessage    `json:"requestData"`
		Justification      *string            `json:"justification"`
		RequestDuration    *string            `json:"requestDuration"`
		AutoApprovalInputs json.RawMessage    `json:"autoApprovalInputs"`
	}
}

type commentReq struct {
	PolicyType string `path:"policyType"`
	RequestID  string `path:"requestId" validate:"uuid"`
	Body       struct {
		Comment *string `json:"comment"`
	}
}

type breakGlassReq struct {
	PolicyType string `path:"policyType"`
	RequestID  string `path:"requestId" validate:"uuid"`
	Body       struct {
		BypassReason string `json:"bypassReason" validate:"min=10,max=500"`
	}
}

type requestPayload struct {
	Version int             `json:"version"`
	Data    json.RawMessage `json:"requestData"`
}

type approvalDecision struct {
	ID             string          `json:"id"`
	StepID         string          `json:"stepId"`
	ApproverUserID string          `json:"approverUserId"`
	Decision       models.Decision `json:"decision"`
	Comment        *string         `json:"comment"`
	CreatedAt      *wireTime       `json:"createdAt"`
}

type requestStep struct {
	ID                string             `json:"id"`
	RequestID         string             `json:"requestId"`
	StepNumber        int                `json:"stepNumber"`
	Name              *string            `json:"name"`
	Status            models.StepStatus  `json:"status"`
	RequiredApprovals int                `json:"requiredApprovals"`
	NotifyApprovers   bool               `json:"notifyApprovers"`
	StartedAt         *wireTime          `json:"startedAt"`
	CompletedAt       *wireTime          `json:"completedAt"`
	Approvers         []Approver         `json:"approvers"`
	Approvals         []approvalDecision `json:"approvals"`
}

type approvalRequest struct {
	ID                          string               `json:"id"`
	ProjectID                   string               `json:"projectId"`
	OrganizationID              string               `json:"organizationId"`
	PolicyID                    *string              `json:"policyId"`
	RequesterID                 *string              `json:"requesterId"`
	RequesterName               string               `json:"requesterName"`
	RequesterEmail              string               `json:"requesterEmail"`
	Type                        string               `json:"type"`
	Status                      models.RequestStatus `json:"status"`
	Justification               *string              `json:"justification"`
	CurrentStep                 int                  `json:"currentStep"`
	RequestData                 requestPayload       `json:"requestData"`
	ExpiresAt                   *wireTime            `json:"expiresAt"`
	CreatedAt                   wireTime             `json:"createdAt"`
	UpdatedAt                   wireTime             `json:"updatedAt"`
	MachineIdentityID           *string              `json:"machineIdentityId"`
	ScopeType                   *string              `json:"scopeType"`
	ScopeID                     *string              `json:"scopeId"`
	AutoApprovedAt              *wireTime            `json:"autoApprovedAt"`
	Steps                       []requestStep        `json:"steps"`
	CanBreakGlass               bool                 `json:"canBreakGlass"`
	CanReview                   bool                 `json:"canReview"`
	IsBreakGlass                bool                 `json:"isBreakGlass"`
	BypassReason                *string              `json:"bypassReason"`
	AutoApproval                json.RawMessage      `json:"autoApproval"`
	ApproversCanNoLongerApprove *bool                `json:"approversCanNoLongerApprove,omitempty"`
}

type wireTime time.Time

func (t wireTime) MarshalJSON() ([]byte, error) {
	return json.Marshal(time.Time(t).UTC().Format("2006-01-02T15:04:05.000Z"))
}

type requestRes struct {
	Request approvalRequest `json:"request"`
}

type requestsRes struct {
	Requests []approvalRequest `json:"requests"`
}

func toRequest(view *service.RequestView) approvalRequest {
	r := view.Request.Record()
	blocked := view.ApproversCanNoLongerApprove
	if blocked == nil && (r.Type == "cert-revocation" || r.Type == "cert-deletion") {
		value := false
		blocked = &value
	}
	steps := make([]requestStep, 0, len(r.Steps))
	for i := range r.Steps {
		step := &r.Steps[i]
		decisions := make([]approvalDecision, 0, len(step.Approvals))
		for _, d := range step.Approvals {
			decisions = append(decisions, approvalDecision{ID: d.ID, StepID: d.StepID, ApproverUserID: d.ApproverUserID,
				Decision: d.Decision, Comment: d.Comment, CreatedAt: (*wireTime)(d.CreatedAt)})
		}
		steps = append(steps, requestStep{ID: step.ID, RequestID: step.RequestID, StepNumber: step.StepNumber, Name: step.Name,
			Status: step.Status, RequiredApprovals: step.RequiredApprovals, NotifyApprovers: step.NotifyApprovers,
			StartedAt: (*wireTime)(step.StartedAt), CompletedAt: (*wireTime)(step.CompletedAt),
			Approvers: toApprovers(step.Approvers), Approvals: decisions})
	}
	return approvalRequest{
		ID: r.ID, ProjectID: r.ProjectID, OrganizationID: r.OrganizationID, PolicyID: r.PolicyID,
		RequesterID: r.Requester.UserID, RequesterName: r.Requester.Name, RequesterEmail: r.Requester.Email,
		Type: r.Type, Status: r.Status, Justification: r.Justification, CurrentStep: r.CurrentStep,
		RequestData: requestPayload{Version: 1, Data: r.Payload}, ExpiresAt: (*wireTime)(r.ExpiresAt),
		CreatedAt: wireTime(r.CreatedAt), UpdatedAt: wireTime(r.UpdatedAt), MachineIdentityID: r.Requester.MachineIdentityID,
		ScopeType: r.ScopeType, ScopeID: r.ScopeID, AutoApprovedAt: (*wireTime)(r.AutoApprovedAt),
		Steps: steps, CanBreakGlass: view.CanBreakGlass, CanReview: view.CanReview != nil && *view.CanReview,
		IsBreakGlass: view.IsBreakGlass, BypassReason: view.BypassReason, ApproversCanNoLongerApprove: blocked,
	}
}

func (h *Handler) requestActor(ctx context.Context, policyType string, create, action bool) (*auth.Identity, error) {
	routes, err := h.routesFor(ctx, policyType)
	if err != nil {
		return nil, err
	}
	if routes.AutoApprovalOnly || (create && !routes.AllowRequestCreation) {
		return nil, routeNotFound(ctx)
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil || !action {
		return actor, err
	}
	modes := routes.RequestAuthModes
	if len(modes) == 0 {
		modes = []auth.AuthMode{auth.AuthModeJWT}
	}
	if !slices.Contains(modes, actor.AuthMode) {
		return nil, errutil.Forbidden("You are not allowed to access this resource").
			WithName("Forbidden access to " + route.Request(ctx).URL.RequestURI())
	}
	return actor, nil
}

func auditText(value *string, path ...string) error {
	if value != nil && validate.ContainsLogUnsafeCharactersMultiline(*value) {
		return invalidInput("Value cannot contain control, escape, bidirectional or zero-width characters", path...)
	}
	return nil
}

func (h *Handler) requestResult(ctx context.Context, actor *auth.Identity, action AuditAction, view *service.RequestView, comment *string) (*requestRes, error) {
	h.audit.Record(ctx, actor, &AuditEvent{Action: action, ProjectID: view.Request.ProjectID(), Request: view.Request, Comment: comment})
	return &requestRes{Request: toRequest(view)}, nil
}

func (h *Handler) registerRequests(r *route.Router, policyType string) {
	registerTypeRoute(r, policyType, route.Route[scopeQuery, requestsRes]{
		Method: http.MethodGet, Path: "/{policyType}/requests", OperationID: "listApprovalRequests",
		Description: "List approval requests", Tags: approvalTags, Hidden: true, RateLimit: route.ReadLimit, Auth: approvalRead,
		Handler: func(ctx context.Context, req *scopeQuery) (*requestsRes, error) {
			actor, err := h.requestActor(ctx, req.PolicyType, false, false)
			if err != nil {
				return nil, err
			}
			views, projectID, err := h.svc.ListRequests(ctx, actor, req.PolicyType, req.input())
			if err != nil {
				return nil, err
			}
			out := make([]approvalRequest, 0, len(views))
			for i := range views {
				out = append(out, toRequest(&views[i]))
			}
			h.audit.Record(ctx, actor, &AuditEvent{Action: AuditRequestList, ProjectID: projectID, PolicyType: req.PolicyType, Count: len(out)})
			return &requestsRes{Requests: out}, nil
		},
	})
	if h.types[policyType].AllowRequestCreation {
		registerTypeRoute(r, policyType, route.Route[createRequestReq, requestRes]{
			Method: http.MethodPost, Path: "/{policyType}/requests", OperationID: "createApprovalRequest",
			Description: "Create approval request", Tags: approvalTags, Hidden: true, RateLimit: route.WriteLimit, Auth: approvalManage,
			Handler: h.createRequest,
		})
	}
	registerTypeRoute(r, policyType, route.Route[requestIDReq, requestRes]{
		Method: http.MethodGet, Path: "/{policyType}/requests/{requestId}", OperationID: "getApprovalRequest",
		Description: "Get approval request", Tags: approvalTags, Hidden: true, RateLimit: route.ReadLimit, Auth: approvalRead,
		Handler: func(ctx context.Context, req *requestIDReq) (*requestRes, error) {
			actor, err := h.requestActor(ctx, req.PolicyType, false, false)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.GetRequest(ctx, actor, req.PolicyType, req.RequestID)
			if err != nil {
				return nil, err
			}
			return h.requestResult(ctx, actor, AuditRequestGet, &view, nil)
		},
	})
	registerTypeRoute(r, policyType, route.Route[requestIDReq, requestRes]{
		Method: http.MethodPost, Path: "/{policyType}/requests/{requestId}/cancel", OperationID: "cancelApprovalRequest",
		Description: "Cancel approval request", Tags: approvalTags, Hidden: true, RateLimit: route.WriteLimit, Auth: approvalManage,
		Handler: func(ctx context.Context, req *requestIDReq) (*requestRes, error) {
			actor, err := h.requestActor(ctx, req.PolicyType, false, false)
			if err != nil {
				return nil, err
			}
			request, err := h.svc.CancelRequest(ctx, actor, req.PolicyType, req.RequestID)
			if err != nil {
				return nil, err
			}
			return h.requestResult(ctx, actor, AuditRequestCancel, &service.RequestView{Request: request}, nil)
		},
	})
	h.registerCommentDecision(r, policyType, "/approve", "approveApprovalRequest", "Approve approval request", AuditRequestApprove,
		func(ctx context.Context, actor *auth.Identity, policyType, requestID string, comment *string) (*models.Request, error) {
			result, err := h.svc.ApproveRequest(ctx, actor, policyType, requestID, comment)
			return result.Request, err
		})
	h.registerCommentDecision(r, policyType, "/reject", "rejectApprovalRequest", "Reject approval request", AuditRequestReject, h.svc.RejectRequest)
	registerTypeRoute(r, policyType, route.Route[breakGlassReq, requestRes]{
		Method: http.MethodPost, Path: "/{policyType}/requests/{requestId}/break-glass", OperationID: "breakGlassApprovalRequest",
		Description: "Self-approve an approval request, bypassing its policy", Tags: approvalTags, Hidden: true,
		RateLimit: route.WriteLimit, Auth: approvalRead,
		Handler: func(ctx context.Context, req *breakGlassReq) (*requestRes, error) {
			actor, err := h.requestActor(ctx, req.PolicyType, false, true)
			if err != nil {
				return nil, err
			}
			if err := auditText(&req.Body.BypassReason, "bypassReason"); err != nil {
				return nil, err
			}
			result, err := h.svc.BreakGlassRequest(ctx, actor, req.PolicyType, req.RequestID, req.Body.BypassReason)
			if err != nil {
				return nil, err
			}
			view := service.RequestView{Request: result.Request}
			var grantID string
			if result.Grant != nil {
				view.IsBreakGlass, view.BypassReason = true, result.Grant.Record().BypassReason
				grantID = result.Grant.ID()
			}
			h.audit.Record(ctx, actor, &AuditEvent{
				Action: AuditRequestBreakGlass, ProjectID: result.Request.ProjectID(), Request: result.Request,
				Comment: &req.Body.BypassReason, GrantID: grantID,
			})
			return &requestRes{Request: toRequest(&view)}, nil
		},
	})
}

func (h *Handler) registerCommentDecision(r *route.Router, policyType, path, operationID, description string, action AuditAction,
	decide func(context.Context, *auth.Identity, string, string, *string) (*models.Request, error)) {
	registerTypeRoute(r, policyType, route.Route[commentReq, requestRes]{
		Method: http.MethodPost, Path: "/{policyType}/requests/{requestId}" + path, OperationID: operationID,
		Description: description, Tags: approvalTags, Hidden: true, RateLimit: route.WriteLimit, Auth: approvalRead,
		Handler: func(ctx context.Context, req *commentReq) (*requestRes, error) {
			actor, err := h.requestActor(ctx, req.PolicyType, false, true)
			if err != nil {
				return nil, err
			}
			if err := auditText(req.Body.Comment, "comment"); err != nil {
				return nil, err
			}
			request, err := decide(ctx, actor, req.PolicyType, req.RequestID, req.Body.Comment)
			if err != nil {
				return nil, err
			}
			return h.requestResult(ctx, actor, action, &service.RequestView{Request: request}, req.Body.Comment)
		},
	})
}

func (h *Handler) createRequest(ctx context.Context, req *createRequestReq) (*requestRes, error) {
	actor, err := h.requestActor(ctx, req.PolicyType, true, false)
	if err != nil {
		return nil, err
	}
	body := &req.Body
	if !body.Scope.Valid() {
		return nil, errutil.Invalid("Invalid approval policy scope", "scope")
	}
	if !uuidPattern.MatchString(body.ScopeID) {
		return nil, errutil.Invalid("Invalid uuid", "scopeId")
	}
	data, justification, err := parseRequestData(req.PolicyType, body.RequestData, body.Justification)
	if err != nil {
		return nil, err
	}
	var duration string
	if body.RequestDuration != nil {
		if err := durationRange(*body.RequestDuration, time.Minute, 30*24*time.Hour, "Duration must be between 1 minute and 30 days", "requestDuration"); err != nil {
			return nil, err
		}
		duration = *body.RequestDuration
	}
	if len(body.AutoApprovalInputs) != 0 {
		var inputs []json.RawMessage
		if json.Unmarshal(body.AutoApprovalInputs, &inputs) != nil || inputs == nil || len(inputs) > 10 {
			return nil, errutil.Invalid("Expected an array with at most 10 inputs", "autoApprovalInputs")
		}
		if len(inputs) != 0 {
			return nil, notPorted("Approval request auto-approval inputs")
		}
	}
	in := service.CreateRequestInput{ScopeInput: service.ScopeInput{Scope: body.Scope, ScopeID: body.ScopeID},
		RequestData: data, Justification: justification, RequestDuration: duration}
	if actor.AuthMode == auth.AuthModeIdentityAccessToken {
		id := actor.ActorID.String()
		in.MachineIdentityID, in.RequesterName = &id, actor.Name
		if in.RequesterName == "" {
			in.RequesterName = "Machine Identity"
		}
	} else {
		in.RequesterName, in.RequesterEmail = actor.Name, actor.Email
		if h.requesters != nil {
			in.RequesterName, err = h.requesters.UserDisplayName(ctx, actor)
			if err != nil {
				return nil, err
			}
		}
	}
	request, err := h.svc.CreateRequest(ctx, actor, req.PolicyType, &in)
	if err != nil {
		return nil, err
	}
	view, err := h.svc.DescribeRequest(ctx, actor, request)
	if err != nil {
		return nil, err
	}
	if duration == "" {
		duration = "infinite"
	}
	if justification != nil && *justification == "" {
		justification = nil
	}
	h.audit.Record(ctx, actor, &AuditEvent{Action: AuditRequestCreate, ProjectID: request.ProjectID(), Request: request, Reason: justification, Duration: duration})
	return &requestRes{Request: toRequest(&view)}, nil
}
