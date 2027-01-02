// Package handler declares the legacy access request routes under /api/v1/access-approvals/requests.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc       *service.Service
	audit     Audit
	telemetry Telemetry
}

// Audit records the audit log event of a request change, failing the request when it cannot.
type Audit interface {
	RecordOrFail(context.Context, *auth.Identity, *audit.RecordInput) error
}

type Telemetry interface {
	Record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any)
}

func New(svc *service.Service, audits Audit, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, audit: audits, telemetry: telemetry}
}

type Approval struct {
	ID                 string          `json:"id"`
	PolicyID           *string         `json:"policyId"`
	PrivilegeID        *string         `json:"privilegeId"`
	IsTemporary        bool            `json:"isTemporary"`
	TemporaryRange     *string         `json:"temporaryRange"`
	Permissions        json.RawMessage `json:"permissions,omitempty"`
	CreatedAt          time.Time       `json:"createdAt"`
	UpdatedAt          time.Time       `json:"updatedAt"`
	RequestedByUserID  string          `json:"requestedByUserId"`
	Note               *string         `json:"note"`
	PrivilegeDeletedAt *time.Time      `json:"privilegeDeletedAt"`
	Status             string          `json:"status"`
	EditedByUserID     *string         `json:"editedByUserId"`
	EditNote           *string         `json:"editNote"`
	ExpiresAt          *time.Time      `json:"expiresAt"`
	ApprovedAt         *time.Time      `json:"approvedAt"`
	RevokedAt          *time.Time      `json:"revokedAt"`
	ApprovedByUserID   *string         `json:"approvedByUserId"`
	RevokedByUserID    *string         `json:"revokedByUserId"`
	BypassReason       *string         `json:"bypassReason"`
}

func toApproval(l models.Legacy) Approval {
	return Approval{ID: l.ID, PolicyID: l.PolicyID, PrivilegeID: l.PrivilegeID, IsTemporary: l.IsTemporary, TemporaryRange: l.TemporaryRange,
		Permissions: l.Permissions, CreatedAt: l.CreatedAt, UpdatedAt: l.UpdatedAt, RequestedByUserID: l.RequestedByUserID, Note: l.Note,
		Status: string(l.Status), ExpiresAt: l.ExpiresAt, ApprovedAt: l.ApprovedAt, RevokedAt: l.RevokedAt,
		ApprovedByUserID: l.ApprovedByUserID, RevokedByUserID: l.RevokedByUserID, BypassReason: l.BypassReason}
}

type User struct {
	UserID    string  `json:"userId"`
	Email     *string `json:"email"`
	FirstName *string `json:"firstName"`
	LastName  *string `json:"lastName"`
	Username  string  `json:"username"`
}

func toUser(u *service.User) *User {
	if u == nil {
		return nil
	}
	return &User{UserID: u.UserID, Email: u.Email, FirstName: u.FirstName, LastName: u.LastName, Username: u.Username}
}

type Privilege struct {
	MembershipID             string          `json:"membershipId"`
	IsTemporary              bool            `json:"isTemporary"`
	TemporaryMode            *string         `json:"temporaryMode"`
	TemporaryRange           *string         `json:"temporaryRange"`
	TemporaryAccessStartTime *time.Time      `json:"temporaryAccessStartTime"`
	TemporaryAccessEndTime   *time.Time      `json:"temporaryAccessEndTime"`
	Permissions              json.RawMessage `json:"permissions,omitempty"`
}

type Approver struct {
	IsOrgMembershipActive bool    `json:"isOrgMembershipActive"`
	UserID                string  `json:"userId"`
	Sequence              int     `json:"sequence"`
	ApprovalsRequired     int     `json:"approvalsRequired"`
	Email                 *string `json:"email"`
	Username              string  `json:"username"`
}

type DelegatedType struct {
	Type string `json:"type"`
}

type Policy struct {
	ID                    *string        `json:"id"`
	Name                  string         `json:"name"`
	Approvals             int            `json:"approvals"`
	Approvers             []Approver     `json:"approvers"`
	Bypassers             []string       `json:"bypassers"`
	SecretPath            string         `json:"secretPath"`
	EnvID                 string         `json:"envId"`
	EnforcementLevel      string         `json:"enforcementLevel"`
	DeletedAt             *time.Time     `json:"deletedAt"`
	AllowedSelfApprovals  bool           `json:"allowedSelfApprovals"`
	MaxTimePeriod         *string        `json:"maxTimePeriod"`
	RequestExpirationTime *string        `json:"requestExpirationTime"`
	RequireJustification  bool           `json:"requireJustification"`
	DelegatedApproval     *DelegatedType `json:"delegatedApproval"`
}

type Reviewer struct {
	IsOrgMembershipActive bool   `json:"isOrgMembershipActive"`
	UserID                string `json:"userId"`
	Status                string `json:"status"`
}

type DelegatedRequest struct {
	Status       string  `json:"status"`
	StatusReason *string `json:"statusReason"`
	Provider     any     `json:"provider"`
}

type ListedRequest struct {
	Approval
	EnvironmentName   string            `json:"environmentName"`
	IsApproved        bool              `json:"isApproved"`
	Privilege         *Privilege        `json:"privilege"`
	Policy            Policy            `json:"policy"`
	DelegatedApproval *DelegatedRequest `json:"delegatedApproval"`
	Reviewers         []Reviewer        `json:"reviewers"`
	RequestedByUser   User              `json:"requestedByUser"`
	ApprovedByUser    *User             `json:"approvedByUser"`
	RevokedByUser     *User             `json:"revokedByUser"`
}

func toListed(item *service.Item) ListedRequest {
	p := item.Policy
	policy := Policy{ID: p.ID, Name: p.Name, Approvals: p.Approvals, Approvers: make([]Approver, 0, len(p.Approvers)), Bypassers: p.Bypassers,
		SecretPath: p.SecretPath, EnvID: p.EnvID, EnforcementLevel: p.EnforcementLevel, DeletedAt: p.DeletedAt,
		AllowedSelfApprovals: p.AllowedSelfApprovals, MaxTimePeriod: p.MaxTimePeriod, RequestExpirationTime: p.RequestExpirationTime,
		RequireJustification: p.RequireJustification}
	for _, a := range p.Approvers {
		policy.Approvers = append(policy.Approvers, Approver{IsOrgMembershipActive: a.IsOrgMembershipActive, UserID: a.UserID,
			Sequence: a.Sequence, ApprovalsRequired: a.ApprovalsRequired, Email: a.Email, Username: a.Username})
	}
	if p.DelegatedType != nil {
		policy.DelegatedApproval = &DelegatedType{Type: *p.DelegatedType}
	}
	out := ListedRequest{Approval: toApproval(item.Legacy), EnvironmentName: item.EnvironmentName, IsApproved: item.Status == models.StatusApproved,
		Policy: policy, Reviewers: make([]Reviewer, 0, len(item.Reviewers)), RequestedByUser: *toUser(&item.RequestedBy),
		ApprovedByUser: toUser(item.ApprovedBy), RevokedByUser: toUser(item.RevokedBy)}
	for _, r := range item.Reviewers {
		out.Reviewers = append(out.Reviewers, Reviewer{IsOrgMembershipActive: r.IsOrgMembershipActive, UserID: r.UserID, Status: r.Status})
	}
	if pr := item.Privilege; pr != nil {
		membershipID := ""
		if pr.ProjectID != nil {
			membershipID = *pr.ProjectID
		}
		out.Privilege = &Privilege{MembershipID: membershipID, IsTemporary: pr.IsTemporary, TemporaryMode: pr.TemporaryMode,
			TemporaryRange: pr.TemporaryRange, TemporaryAccessStartTime: pr.TemporaryAccessStartTime,
			TemporaryAccessEndTime: pr.TemporaryAccessEndTime, Permissions: pr.Permissions}
	}
	if d := item.Delegated; d != nil {
		out.DelegatedApproval = &DelegatedRequest{Status: d.Status, StatusReason: d.StatusReason, Provider: d.Provider}
	}
	return out
}

type listReq struct {
	ProjectSlug  string  `query:"projectSlug" validate:"required"`
	AuthorUserID *string `query:"authorUserId" validate:"omitempty,uuid"`
	EnvSlug      *string `query:"envSlug"`
}

type listRes struct {
	Requests []ListedRequest `json:"requests"`
}

type countReq struct {
	ProjectSlug string  `query:"projectSlug" validate:"required"`
	PolicyID    *string `query:"policyId"`
}

type countRes struct {
	PendingCount   int `json:"pendingCount"`
	FinalizedCount int `json:"finalizedCount"`
}

type updateReq struct {
	RequestID string `path:"requestId"`
	Body      struct {
		TemporaryRange *string `json:"temporaryRange" validate:"required"`
		EditNote       *string `json:"editNote" validate:"required,max=255"`
	}
}

type requestRes struct {
	Request Approval `json:"request"`
}

type approvalRes struct {
	Approval Approval `json:"approval"`
}

type delegatedReq struct {
	RequestID string `path:"requestId" validate:"uuid"`
}

type requestIDReq struct {
	RequestID string `path:"requestId"`
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[createReq, approvalRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createAccessApprovalRequest",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), Validate: validateCreate, Handler: h.create,
	})
	route.Register(r, route.Route[countReq, countRes]{
		Method: http.MethodGet, Path: "/count", OperationID: "getAccessApprovalRequestCount",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), Handler: h.count,
	})
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listAccessApprovalRequests",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), Handler: h.list,
	})
	route.Register(r, route.Route[reviewReq, reviewRes]{
		Method: http.MethodPost, Path: "/{requestId}/review", OperationID: "reviewAccessApprovalRequest",
		Auth: route.Auth(auth.AuthModeJWT), Handler: h.review,
	})
	route.Register(r, route.Route[requestIDReq, route.Empty]{
		Method: http.MethodPost, Path: "/{requestId}/revoke", OperationID: "revokeAccessApprovalRequest",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), Handler: notPorted[requestIDReq, route.Empty]("Revoke access approval request"),
	})
	route.Register(r, route.Route[delegatedReq, requestRes]{
		Method: http.MethodPost, Path: "/{requestId}/retry-delegated-dispatch",
		OperationID: "retryAccessApprovalRequestDelegatedDispatch",
		RateLimit:   route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT), Handler: h.retry,
	})
	route.Register(r, route.Route[delegatedReq, requestRes]{
		Method: http.MethodPost, Path: "/{requestId}/cancel-delegated-dispatch",
		OperationID: "cancelAccessApprovalRequest",
		RateLimit:   route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT), Handler: h.cancel,
	})
	route.Register(r, route.Route[updateReq, approvalRes]{
		Method: http.MethodPatch, Path: "/{requestId}", OperationID: "updateAccessApprovalRequest",
		Auth: route.Auth(auth.AuthModeJWT), Validate: validateUpdate, Handler: h.update,
	})
}

func notPorted[Req, Res any](description string) func(context.Context, *Req) (*Res, error) {
	return func(context.Context, *Req) (*Res, error) {
		return nil, errutil.NotImplemented("%s is not available yet", description)
	}
}

func (h *Handler) list(ctx context.Context, req *listReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	items, err := h.svc.List(ctx, actor, &service.ListInput{ProjectSlug: req.ProjectSlug, AuthorUserID: req.AuthorUserID, EnvSlug: req.EnvSlug})
	if err != nil {
		return nil, err
	}
	out := &listRes{Requests: make([]ListedRequest, 0, len(items))}
	for i := range items {
		out.Requests = append(out.Requests, toListed(&items[i]))
	}
	return out, nil
}

func (h *Handler) count(ctx context.Context, req *countReq) (*countRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	count, err := h.svc.Count(ctx, actor, req.ProjectSlug, req.PolicyID)
	if err != nil {
		return nil, err
	}
	return &countRes{PendingCount: count.PendingCount, FinalizedCount: count.FinalizedCount}, nil
}

const invalidPeriod = "Invalid time period format or value. Must be a positive duration (e.g., '1h', '30m', '2d')."

func validateUpdate(_ context.Context, req *updateReq) error {
	if ms, ok := config.ParseMs(*req.Body.TemporaryRange); !ok || ms <= 0 {
		return errutil.Invalid(invalidPeriod, "temporaryRange")
	}
	return nil
}

func (h *Handler) update(context.Context, *updateReq) (*approvalRes, error) {
	return nil, errutil.BadRequest("Access requests on the global approval system cannot be edited")
}

func (h *Handler) revoke(ctx context.Context, req *requestIDReq) (*requestRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	revoked, err := h.svc.Revoke(ctx, actor, req.RequestID)
	if err != nil {
		return nil, err
	}
	if err := h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: revoked.ProjectID, Event: audit.Event{
		Type: audit.EventTypeAccessApprovalRequestRevoke,
		Metadata: audit.AccessApprovalRequestRevokeEventMetadata{RequestID: revoked.Request.ID,
			RequestedByUserID: revoked.Request.RequestedByUserID, PolicyID: deref(revoked.Request.PolicyID)},
	}}); err != nil {
		return nil, err
	}
	return &requestRes{Request: toApproval(revoked.Request)}, nil
}

func (h *Handler) retry(ctx context.Context, req *delegatedReq) (*requestRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	out, err := h.svc.RetryDelegatedDispatch(ctx, actor, req.RequestID)
	if err != nil {
		return nil, err
	}
	d := out.AuditDetails
	if err := h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: out.ProjectID, Event: audit.Event{
		Type: audit.EventTypeAccessApprovalRequestDelegatedDispatchRetry,
		Metadata: audit.AccessApprovalRequestDelegatedDispatchRetryEventMetadata{RequestID: out.Request.ID,
			RequestedByUserID: out.Request.RequestedByUserID, RequestedByUserName: d.RequesterName, RequestedByUserEmail: d.RequesterEmail,
			PolicyID: deref(out.Request.PolicyID), PolicyName: d.PolicyName, Environment: d.Environment, SecretPath: d.SecretPath,
			DelegatedApprovalType: out.DelegatedApprovalType},
	}}); err != nil {
		return nil, err
	}
	return &requestRes{Request: toApproval(out.Request)}, nil
}

func (h *Handler) cancel(ctx context.Context, req *delegatedReq) (*requestRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	out, err := h.svc.CancelDelegatedDispatch(ctx, actor, req.RequestID)
	if err != nil {
		return nil, err
	}
	d := out.AuditDetails
	if err := h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: out.ProjectID, Event: audit.Event{
		Type: audit.EventTypeAccessApprovalRequestCancel,
		Metadata: audit.AccessApprovalRequestCancelEventMetadata{RequestID: out.Request.ID,
			RequestedByUserID: out.Request.RequestedByUserID, RequestedByUserName: d.RequesterName, RequestedByUserEmail: d.RequesterEmail,
			PolicyID: deref(out.Request.PolicyID), PolicyName: d.PolicyName, Environment: d.Environment, SecretPath: d.SecretPath},
	}}); err != nil {
		return nil, err
	}
	return &requestRes{Request: toApproval(out.Request)}, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

type reviewReq struct {
	RequestID string `path:"requestId"`
	Body      struct {
		Status       string  `json:"status" validate:"required,oneof=approved rejected" enum:"approved,rejected"`
		BypassReason *string `json:"bypassReason" validate:"omitempty,min=10,max=1000"`
	}
}

type Review struct {
	ID             string    `json:"id"`
	Status         string    `json:"status"`
	RequestID      string    `json:"requestId"`
	CreatedAt      time.Time `json:"createdAt"`
	UpdatedAt      time.Time `json:"updatedAt"`
	ReviewerUserID string    `json:"reviewerUserId"`
}

type reviewRes struct {
	Review Review `json:"review"`
}

func (h *Handler) review(ctx context.Context, req *reviewReq) (*reviewRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	review, err := h.svc.Review(ctx, actor, req.RequestID, service.ReviewInput{
		Approve: req.Body.Status == string(models.StatusApproved), BypassReason: req.Body.BypassReason,
	})
	if err != nil {
		return nil, err
	}
	metadata := audit.AccessApprovalRequestReviewEventMetadata{
		RequestID: review.RequestID, PolicyID: review.PolicyID, ReviewStatus: req.Body.Status, IsBypass: &review.IsBypass,
	}
	if review.IsBypass {
		metadata.BypassReason = req.Body.BypassReason
	}
	if err := h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: review.ProjectID, Event: audit.Event{
		Type: audit.EventTypeAccessApprovalRequestReview, Metadata: metadata,
	}}); err != nil {
		return nil, err
	}
	h.telemetry.Record(ctx, actor, telemetrymodels.EventAccessApprovalRequestReviewed, map[string]any{
		"requestId": review.RequestID, "projectId": review.ProjectID, "reviewStatus": req.Body.Status,
	})
	return &reviewRes{Review: Review{
		ID: review.ID, Status: review.Decision.Status, RequestID: review.RequestID,
		CreatedAt: review.Decision.CreatedAt, UpdatedAt: review.Decision.CreatedAt, ReviewerUserID: review.ReviewerUserID,
	}}, nil
}

type createReq struct {
	ProjectSlug string `query:"projectSlug" validate:"required"`
	Body        struct {
		Permissions    json.RawMessage `json:"permissions" validate:"required"`
		IsTemporary    *bool           `json:"isTemporary" validate:"required"`
		TemporaryRange *string         `json:"temporaryRange"`
		Note           *string         `json:"note" validate:"omitempty,max=255"`
	}
}

// validateCreate ports the Zod body: permissions is a nonempty list of [string, string, ...] tuples, and a
// temporaryRange of "" or "permanent" means none.
func validateCreate(_ context.Context, req *createReq) error {
	req.ProjectSlug = strings.TrimSpace(req.ProjectSlug)
	var tuples [][]json.RawMessage
	if err := json.Unmarshal(req.Body.Permissions, &tuples); err != nil {
		return errutil.Invalid("Expected array, received "+jsonKind(req.Body.Permissions), "permissions")
	}
	if len(tuples) == 0 {
		return errutil.Invalid("Array must contain at least 1 element(s)", "permissions")
	}
	for i, tuple := range tuples {
		if len(tuple) < 2 {
			return errutil.Invalid("Array must contain at least 2 element(s)", "permissions", i)
		}
		for j := 0; j < 2; j++ {
			var text string
			if json.Unmarshal(tuple[j], &text) != nil {
				return errutil.Invalid("Expected string, received "+jsonKind(tuple[j]), "permissions", i, j)
			}
		}
	}
	if r := req.Body.TemporaryRange; r != nil && (*r == "" || *r == "permanent") {
		req.Body.TemporaryRange = nil
	}
	if r := req.Body.TemporaryRange; r != nil {
		if ms, ok := config.ParseMs(*r); !ok || ms <= 0 {
			return errutil.Invalid(invalidPeriod, "temporaryRange")
		}
	}
	return nil
}

func jsonKind(raw json.RawMessage) string {
	switch t := strings.TrimSpace(string(raw)); {
	case t == "null":
		return "null"
	case strings.HasPrefix(t, "{"):
		return "object"
	case strings.HasPrefix(t, "["):
		return "array"
	case strings.HasPrefix(t, "\""):
		return "string"
	case t == "true" || t == "false":
		return "boolean"
	default:
		return "number"
	}
}

func (h *Handler) create(ctx context.Context, req *createReq) (*approvalRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	in := &service.CreateInput{ProjectSlug: req.ProjectSlug, Permissions: req.Body.Permissions,
		IsTemporary: *req.Body.IsTemporary, TemporaryRange: req.Body.TemporaryRange, Note: req.Body.Note}
	out, err := h.svc.Create(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	metadata := audit.AccessApprovalRequestCreateEventMetadata{RequestID: out.Request.ID, PolicyID: deref(out.Request.PolicyID),
		IsTemporary: in.IsTemporary, TemporaryRange: in.TemporaryRange, Permissions: in.Permissions}
	if in.Note != nil && *in.Note != "" {
		metadata.Note = in.Note
	}
	if err := h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: out.ProjectID, Event: audit.Event{
		Type: audit.EventTypeAccessApprovalRequestCreate, Metadata: metadata,
	}}); err != nil {
		return nil, err
	}
	properties := map[string]any{"requestId": out.Request.ID, "projectId": out.ProjectID, "isTemporary": in.IsTemporary}
	if in.TemporaryRange != nil {
		properties["temporaryRange"] = *in.TemporaryRange
	}
	h.telemetry.Record(ctx, actor, telemetrymodels.EventAccessApprovalRequestCreated, properties)
	return &approvalRes{Approval: toApproval(out.Request)}, nil
}
