// Package handler declares PAM's access request routes.
// Spec: backend/src/ee/routes/v1/pam-routers/pam-access-request-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/pam/accessrequest/models"
	"github.com/infisical/api/internal/domain/pam/accessrequest/service"
	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditLog records the events the TS route writes after a request is created.
type AuditLog interface {
	RecordRequestCreated(ctx context.Context, actor *auth.Identity, projectID string, created *service.Created, duration string, reason *string) error
	RecordPolicyBypassed(ctx context.Context, actor *auth.Identity, projectID string, created *service.Created, duration, reason string) error
}

type Handler struct {
	svc        *service.Service
	audit      AuditLog
	pamProject func(http.Handler) http.Handler
}

func New(svc *service.Service, audit AuditLog, pamProject func(http.Handler) http.Handler) *Handler {
	return &Handler{svc: svc, audit: audit, pamProject: pamProject}
}

type (
	createReq struct {
		Body struct {
			AccountID            *string           `json:"accountId" validate:"omitempty,uuid"`
			Path                 *string           `json:"path" validate:"omitempty,min=3,max=1024" doc:"Account path in the format 'folderName/accountName'"`
			Reason               *string           `json:"reason" validate:"omitempty,max=500"`
			Duration             string            `json:"duration"`
			AccessType           string            `json:"accessType" validate:"omitempty,oneof=session credential" enum:"session,credential"`
			BreakGlass           *bool             `json:"breakGlass"`
			AutoApprovalInputs   []json.RawMessage `json:"autoApprovalInputs" validate:"max=10"`
			DeviceVerificationID *string           `json:"deviceVerificationId" validate:"omitempty,uuid"`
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
	timeJSON time.Time

	approvalRequest struct {
		ID                string          `json:"id"`
		ProjectID         string          `json:"projectId"`
		OrganizationID    string          `json:"organizationId"`
		PolicyID          *string         `json:"policyId"`
		RequesterID       *string         `json:"requesterId"`
		RequesterName     string          `json:"requesterName"`
		RequesterEmail    string          `json:"requesterEmail"`
		Type              string          `json:"type"`
		Status            string          `json:"status"`
		Justification     *string         `json:"justification"`
		CurrentStep       int             `json:"currentStep"`
		RequestData       requestPayload  `json:"requestData"`
		ExpiresAt         *timeJSON       `json:"expiresAt"`
		CreatedAt         timeJSON        `json:"createdAt"`
		UpdatedAt         timeJSON        `json:"updatedAt"`
		MachineIdentityID *string         `json:"machineIdentityId"`
		ScopeType         *string         `json:"scopeType"`
		ScopeID           *string         `json:"scopeId"`
		AutoApprovedAt    *timeJSON       `json:"autoApprovedAt"`
		AutoApproval      json.RawMessage `json:"autoApproval"`
	}
	requestPayload struct {
		Version     int             `json:"version"`
		RequestData json.RawMessage `json:"requestData"`
	}

	enrichedRequest struct {
		approvalRequest
		AccountName              *string           `json:"accountName"`
		AccountType              *string           `json:"accountType"`
		FolderName               *string           `json:"folderName"`
		AccessType               models.AccessType `json:"accessType"`
		MaxAccessDurationSeconds *int              `json:"maxAccessDurationSeconds"`
		GrantID                  *string           `json:"grantId"`
		GrantExpiresAt           *timeJSON         `json:"grantExpiresAt"`
		GrantCreatedAt           *timeJSON         `json:"grantCreatedAt"`
		GrantStatus              *string           `json:"grantStatus"`
		IsBreakGlass             bool              `json:"isBreakGlass"`
		BypassReason             *string           `json:"bypassReason"`
	}

	createRes struct {
		Request approvalRequest `json:"request"`
	}
	listRes struct {
		Requests   []enrichedRequest `json:"requests"`
		TotalCount int               `json:"totalCount"`
	}
	pendingRes struct {
		Requests []enrichedRequest `json:"requests"`
	}
	countRes struct {
		PendingCount int  `json:"pendingCount"`
		IsApprover   bool `json:"isApprover"`
	}
	rosterApprover struct {
		Type        approvalmodels.ApproverType `json:"type"`
		Name        string                      `json:"name"`
		MemberCount *int                        `json:"memberCount,omitempty"`
	}
	rosterStep struct {
		RequiredApprovals int              `json:"requiredApprovals"`
		Approvers         []rosterApprover `json:"approvers"`
	}
	approversRes struct {
		AutoApprovalInputs []any        `json:"autoApprovalInputs"`
		AutoApprovalOnly   bool         `json:"autoApprovalOnly"`
		Steps              []rosterStep `json:"steps"`
	}
)

func (t timeJSON) MarshalJSON() ([]byte, error) {
	return json.Marshal(time.Time(t).UTC().Format("2006-01-02T15:04:05.000Z"))
}

func toTime(t *time.Time) *timeJSON { return (*timeJSON)(t) }

func toRequest(r *approvalmodels.Request) approvalRequest {
	rec := r.Record()
	payload := rec.Payload
	if len(payload) == 0 {
		payload = json.RawMessage("null")
	}
	return approvalRequest{
		ID: rec.ID, ProjectID: rec.ProjectID, OrganizationID: rec.OrganizationID, PolicyID: rec.PolicyID,
		RequesterID: rec.Requester.UserID, RequesterName: rec.Requester.Name, RequesterEmail: rec.Requester.Email,
		Type: rec.Type, Status: string(rec.Status), Justification: rec.Justification, CurrentStep: rec.CurrentStep,
		RequestData: requestPayload{Version: 1, RequestData: payload}, ExpiresAt: toTime(rec.ExpiresAt),
		CreatedAt: timeJSON(rec.CreatedAt), UpdatedAt: timeJSON(rec.UpdatedAt), MachineIdentityID: rec.Requester.MachineIdentityID,
		ScopeType: rec.ScopeType, ScopeID: rec.ScopeID, AutoApprovedAt: toTime(rec.AutoApprovedAt),
	}
}

func toEnriched(rows []service.RequestRow) []enrichedRequest {
	out := make([]enrichedRequest, 0, len(rows))
	for _, row := range rows {
		e := enrichedRequest{
			approvalRequest: toRequest(row.Request), AccountName: row.AccountName, AccountType: row.AccountType,
			FolderName: row.FolderName, AccessType: row.AccessType, MaxAccessDurationSeconds: row.MaxAccessDurationSeconds,
		}
		if g := row.Grant; g != nil {
			rec := g.Record()
			status := string(rec.Status)
			e.GrantID, e.GrantExpiresAt, e.GrantCreatedAt, e.GrantStatus = &rec.ID, toTime(rec.ExpiresAt), toTime(rec.CreatedAt), &status
			e.IsBreakGlass, e.BypassReason = rec.IsBreakGlass, rec.BypassReason
		}
		out = append(out, e)
	}
	return out
}

func validateCreate(_ context.Context, req *createReq) error {
	duration := strings.TrimSpace(req.Body.Duration)
	if _, ok := approvalmodels.ParseDuration(duration); !ok || len(duration) > 32 {
		return errutil.Invalid("Invalid access duration. Use a single unit like '30m', '2h', or '1d'", "duration")
	}
	if req.Body.AccountID == nil && req.Body.Path == nil {
		return errutil.Invalid("Either 'accountId' or 'path' is required", "")
	}
	return nil
}

// Register mounts the routes under /api/v1/pam/access-requests.
func (h *Handler) Register(r *route.Router) {
	readAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	middleware := []func(http.Handler) http.Handler{h.pamProject}

	route.Register(r, route.Route[createReq, createRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createPamAccessRequest", Hidden: true,
		Auth:      route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		RateLimit: route.WriteLimit, Middleware: middleware, Validate: validateCreate,
		Handler: h.create,
	})
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listPamAccessRequests", Hidden: true,
		Auth: readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			rows, total, err := h.svc.ListRequests(ctx, actor, projectid.PAM(ctx), req.FolderID, req.Status, req.Offset, req.Limit)
			if err != nil {
				return nil, err
			}
			return &listRes{Requests: toEnriched(rows), TotalCount: total}, nil
		},
	})
	route.Register(r, route.Route[pendingReq, pendingRes]{
		Method: http.MethodGet, Path: "/pending-my-approval", OperationID: "listPamAccessRequestsPendingMyApproval", Hidden: true,
		Auth: readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *pendingReq) (*pendingRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			rows, err := h.svc.ListPendingMyApproval(ctx, actor, projectid.PAM(ctx), req.FolderID)
			if err != nil {
				return nil, err
			}
			return &pendingRes{Requests: toEnriched(rows)}, nil
		},
	})
	route.Register(r, route.Route[route.Empty, countRes]{
		Method: http.MethodGet, Path: "/pending-my-approval/count", OperationID: "countPamAccessRequestsPendingMyApproval", Hidden: true,
		Auth: readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, _ *route.Empty) (*countRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			count, isApprover, err := h.svc.CountPendingMyApproval(ctx, actor, projectid.PAM(ctx))
			if err != nil {
				return nil, err
			}
			return &countRes{PendingCount: count, IsApprover: isApprover}, nil
		},
	})
	route.Register(r, route.Route[approversReq, approversRes]{
		Method: http.MethodGet, Path: "/accounts/{accountId}/approvers", OperationID: "listPamAccountApprovers", Hidden: true,
		Auth: readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *approversReq) (*approversRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			roster, err := h.svc.GetAccountApprovers(ctx, actor, projectid.PAM(ctx), req.AccountID, models.AccessType(req.AccessType))
			if err != nil {
				return nil, err
			}
			res := &approversRes{AutoApprovalInputs: []any{}, AutoApprovalOnly: roster.AutoApprovalOnly, Steps: []rosterStep{}}
			for _, step := range roster.Steps {
				rs := rosterStep{RequiredApprovals: step.RequiredApprovals, Approvers: []rosterApprover{}}
				for _, a := range step.Approvers {
					rs.Approvers = append(rs.Approvers, rosterApprover{Type: a.Type, Name: a.Name, MemberCount: a.MemberCount})
				}
				res.Steps = append(res.Steps, rs)
			}
			return res, nil
		},
	})
}

func (h *Handler) create(ctx context.Context, req *createReq) (*createRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if len(req.Body.AutoApprovalInputs) > 0 {
		return nil, errutil.NotImplemented("PAM auto-approval inputs are not available yet")
	}
	accessType := models.AccessSession
	if req.Body.AccessType != "" {
		accessType = models.AccessType(req.Body.AccessType)
	}
	projectID := projectid.PAM(ctx)
	duration := strings.TrimSpace(req.Body.Duration)
	created, err := h.svc.CreateRequest(ctx, actor, projectID, &models.CreateInput{
		AccountID: req.Body.AccountID, Path: req.Body.Path, Reason: req.Body.Reason, Duration: duration,
		AccessType: accessType, BreakGlass: req.Body.BreakGlass != nil && *req.Body.BreakGlass,
		DeviceVerificationID: req.Body.DeviceVerificationID,
	})
	if err != nil {
		return nil, err
	}
	if err := h.audit.RecordRequestCreated(ctx, actor, projectID, created, duration, req.Body.Reason); err != nil {
		return nil, err
	}
	if created.Bypass != nil {
		if err := h.audit.RecordPolicyBypassed(ctx, actor, projectID, created, duration, *req.Body.Reason); err != nil {
			return nil, err
		}
	}
	return &createRes{Request: toRequest(created.Request)}, nil
}
