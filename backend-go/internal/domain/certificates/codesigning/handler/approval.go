package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/service"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type approverJSON struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}

type approvalStepJSON struct {
	RequiredApprovals int            `json:"requiredApprovals"`
	Approvers         []approverJSON `json:"approvers"`
	Name              *string        `json:"name,omitempty"`
	NotifyApprovers   *bool          `json:"notifyApprovers,omitempty"`
}

type approvalPolicyRes struct {
	ID          string             `json:"id"`
	SignerID    string             `json:"signerId"`
	HasSteps    bool               `json:"hasSteps"`
	Steps       []approvalStepJSON `json:"steps"`
	Constraints struct {
		MaxSignings       *int    `json:"maxSignings"`
		MaxWindowDuration *string `json:"maxWindowDuration"`
	} `json:"constraints"`
}

func toApprovalPolicy(signerID string, p *models.ApprovalPolicy) *approvalPolicyRes {
	res := &approvalPolicyRes{ID: p.ID.String(), SignerID: signerID, HasSteps: p.HasSteps(), Steps: []approvalStepJSON{}}
	for _, step := range p.Steps {
		out := approvalStepJSON{RequiredApprovals: step.RequiredApprovals, Approvers: []approverJSON{}, NotifyApprovers: step.NotifyApprovers}
		if step.Name != nil && *step.Name != "" {
			out.Name = step.Name
		}
		for _, a := range step.Approvers {
			out.Approvers = append(out.Approvers, approverJSON{Type: a.Type, ID: a.ID})
		}
		res.Steps = append(res.Steps, out)
	}
	res.Constraints.MaxSignings, res.Constraints.MaxWindowDuration = p.MaxSignings, p.MaxWindowDuration
	return res
}

type signerRequestJSON struct {
	ID                   uuid.UUID       `json:"id"`
	ProjectID            string          `json:"projectId"`
	OrganizationID       uuid.UUID       `json:"organizationId"`
	PolicyID             *uuid.UUID      `json:"policyId"`
	RequesterID          *uuid.UUID      `json:"requesterId"`
	RequesterName        string          `json:"requesterName"`
	RequesterEmail       string          `json:"requesterEmail"`
	Type                 string          `json:"type"`
	Status               string          `json:"status"`
	Justification        *string         `json:"justification"`
	CurrentStep          int             `json:"currentStep"`
	RequestData          json.RawMessage `json:"requestData"`
	ExpiresAt            *time.Time      `json:"expiresAt"`
	CreatedAt            time.Time       `json:"createdAt"`
	UpdatedAt            time.Time       `json:"updatedAt"`
	MachineIdentityID    *uuid.UUID      `json:"machineIdentityId"`
	ScopeType            *string         `json:"scopeType"`
	ScopeID              *uuid.UUID      `json:"scopeId"`
	AutoApprovedAt       *time.Time      `json:"autoApprovedAt"`
	AutoApprovalEvidence json.RawMessage `json:"autoApprovalEvidence"`
	GrantAttributes      json.RawMessage `json:"grantAttributes"`
	GrantExpiresAt       *time.Time      `json:"grantExpiresAt"`
	GrantStatus          *string         `json:"grantStatus"`
	UsedSignings         int             `json:"usedSignings"`
	AccessStatus         string          `json:"accessStatus"`
	MaxSignings          *int            `json:"maxSignings"`
}

func jsonOrNull(raw []byte) json.RawMessage {
	if len(raw) == 0 {
		return json.RawMessage("null")
	}
	return raw
}

func toSignerRequest(r *models.SignerRequest) signerRequestJSON {
	return signerRequestJSON{
		ID: r.ID, ProjectID: r.ProjectID, OrganizationID: r.OrganizationID, PolicyID: r.PolicyID, RequesterID: r.RequesterID,
		RequesterName: r.RequesterName, RequesterEmail: r.RequesterEmail, Type: r.Type, Status: r.Status,
		Justification: r.Justification, CurrentStep: r.CurrentStep, RequestData: jsonOrNull(r.RequestData),
		ExpiresAt: r.ExpiresAt, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, MachineIdentityID: r.MachineIdentityID,
		ScopeType: r.ScopeType, ScopeID: r.ScopeID, AutoApprovedAt: r.AutoApprovedAt,
		AutoApprovalEvidence: jsonOrNull(r.AutoApprovalEvidence), GrantAttributes: jsonOrNull(r.GrantAttributes),
		GrantExpiresAt: r.GrantExpiresAt, GrantStatus: r.GrantStatus, UsedSignings: r.UsedSignings,
		AccessStatus: r.AccessStatus, MaxSignings: r.MaxSignings,
	}
}

type signerIDReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
}

type listRequestsReq struct {
	SignerID string  `path:"signerId" validate:"uuid"`
	Statuses *string `query:"statuses"`
	Offset   int     `query:"offset" default:"0" validate:"min=0"`
	Limit    int     `query:"limit" default:"25" validate:"min=1,max=100"`
}

type listRequestsRes struct {
	Requests   []signerRequestJSON `json:"requests"`
	TotalCount int                 `json:"totalCount"`
}

type revokeRequestReq struct {
	SignerID  string `path:"signerId" validate:"uuid"`
	RequestID string `path:"requestId" validate:"uuid"`
}

type revokeRequestRes struct {
	RequestID string `json:"requestId"`
}

func (h *Handler) registerApprovals(r *route.Router) {
	route.Register(r, route.Route[signerIDReq, approvalPolicyRes]{
		Method: http.MethodGet, Path: "/{signerId}/approval-policy",
		OperationID: "getSignerApprovalPolicy", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Description: "Read the signer's approval policy (steps, approvers, limits)",
		Handler: func(ctx context.Context, req *signerIDReq) (*approvalPolicyRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			policy, err := h.svc.GetApprovalPolicy(ctx, actor, uuid.MustParse(req.SignerID))
			if err != nil {
				return nil, err
			}
			return toApprovalPolicy(req.SignerID, policy), nil
		},
	})

	route.Register(r, route.Route[listRequestsReq, listRequestsRes]{
		Method: http.MethodGet, Path: "/{signerId}/requests",
		OperationID: "listSignerRequests", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Description: "List signing approval requests for a signer",
		Handler: func(ctx context.Context, req *listRequestsReq) (*listRequestsRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			in := &service.ListRequestsInput{Offset: req.Offset, Limit: req.Limit}
			if req.Statuses != nil {
				in.Statuses = models.ParseRequestStatusFilters(*req.Statuses)
			}
			requests, total, err := h.svc.ListRequests(ctx, actor, uuid.MustParse(req.SignerID), in)
			if err != nil {
				return nil, err
			}
			res := &listRequestsRes{Requests: make([]signerRequestJSON, 0, len(requests)), TotalCount: total}
			for i := range requests {
				res.Requests = append(res.Requests, toSignerRequest(&requests[i]))
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[revokeRequestReq, revokeRequestRes]{
		Method: http.MethodPost, Path: "/{signerId}/requests/{requestId}/revoke",
		OperationID: "revokeSignerRequest", Tags: tags, RateLimit: route.WriteLimit, Auth: readAuth,
		Description: "Revoke a pending or active signing request",
		Handler: func(ctx context.Context, req *revokeRequestReq) (*revokeRequestRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			requestID := uuid.MustParse(req.RequestID)
			signer, err := h.svc.RevokeRequest(ctx, actor, uuid.MustParse(req.SignerID), requestID)
			if err != nil {
				return nil, err
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditRevokeRequest, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name(),
				ApprovalRequestID: requestID,
			})
			if err != nil {
				return nil, err
			}
			return &revokeRequestRes{RequestID: req.RequestID}, nil
		},
	})
}
