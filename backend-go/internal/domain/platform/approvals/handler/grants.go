package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	AuditGrantList   AuditAction = "grant-list"
	AuditGrantGet    AuditAction = "grant-get"
	AuditGrantRevoke AuditAction = "grant-revoke"
)

type grantIDReq struct {
	PolicyType string `path:"policyType"`
	GrantID    string `path:"grantId" validate:"uuid"`
}

type revokeGrantReq struct {
	PolicyType string `path:"policyType"`
	GrantID    string `path:"grantId" validate:"uuid"`
	Body       struct {
		RevocationReason *string `json:"revocationReason"`
	}
}

type grantWire struct {
	ID                       string             `json:"id"`
	ProjectID                string             `json:"projectId"`
	RequestID                *string            `json:"requestId"`
	Status                   models.GrantStatus `json:"status"`
	Type                     string             `json:"type"`
	Attributes               json.RawMessage    `json:"attributes"`
	GranteeUserID            *string            `json:"granteeUserId"`
	GranteeMachineIdentityID *string            `json:"granteeMachineIdentityId"`
	IsBreakGlass             bool               `json:"isBreakGlass"`
	BypassReason             *string            `json:"bypassReason"`
	CreatedAt                *wireTime          `json:"createdAt"`
	ExpiresAt                *wireTime          `json:"expiresAt"`
	RevokedAt                *wireTime          `json:"revokedAt"`
	RevokedByUserID          *string            `json:"revokedByUserId"`
	RevocationReason         *string            `json:"revocationReason"`
}

func toGrant(g *models.GrantRecord) grantWire {
	return grantWire{ID: g.ID, ProjectID: g.ProjectID, RequestID: g.RequestID, Status: g.Status, Type: g.Type, Attributes: g.Attributes,
		GranteeUserID: g.GranteeUserID, GranteeMachineIdentityID: g.GranteeMachineIdentityID, IsBreakGlass: g.IsBreakGlass, BypassReason: g.BypassReason,
		CreatedAt: (*wireTime)(g.CreatedAt), ExpiresAt: (*wireTime)(g.ExpiresAt), RevokedAt: (*wireTime)(g.RevokedAt),
		RevokedByUserID: g.RevokedByUserID, RevocationReason: g.RevocationReason}
}

type grantRes struct {
	Grant grantWire `json:"grant"`
}
type grantsRes struct {
	Grants []grantWire `json:"grants"`
}

type checkMatchReq struct {
	PolicyType string `path:"policyType"`
	Body       struct {
		ProjectID string          `json:"projectId" validate:"required,uuid"`
		Inputs    json.RawMessage `json:"inputs"`
	}
}

type matchDuration struct {
	Max json.RawMessage `json:"max"`
}
type matchConstraints struct {
	AccessDuration matchDuration `json:"accessDuration"`
}

type checkMatchRes struct {
	RequiresApproval bool              `json:"requiresApproval"`
	HasActiveGrant   bool              `json:"hasActiveGrant"`
	Constraints      *matchConstraints `json:"constraints,omitempty"`
}

func (h *Handler) registerGrants(r *route.Router, policyType string) {
	registerTypeRoute(r, policyType, route.Route[scopeQuery, grantsRes]{
		Method: http.MethodGet, Path: "/{policyType}/grants", OperationID: "listApprovalGrants",
		Description: "List approval grants", Tags: approvalTags, Hidden: true, RateLimit: route.ReadLimit, Auth: approvalRead,
		Handler: func(ctx context.Context, req *scopeQuery) (*grantsRes, error) {
			actor, err := h.requestActor(ctx, req.PolicyType, false, false)
			if err != nil {
				return nil, err
			}
			grants, projectID, err := h.svc.ListGrants(ctx, actor, req.PolicyType, req.input())
			if err != nil {
				return nil, err
			}
			out := make([]grantWire, 0, len(grants))
			for i := range grants {
				out = append(out, toGrant(&grants[i]))
			}
			h.audit.Record(ctx, actor, &AuditEvent{Action: AuditGrantList, PolicyType: req.PolicyType, ProjectID: projectID, Count: len(out)})
			return &grantsRes{Grants: out}, nil
		},
	})
	registerTypeRoute(r, policyType, route.Route[grantIDReq, grantRes]{
		Method: http.MethodGet, Path: "/{policyType}/grants/{grantId}", OperationID: "getApprovalGrant",
		Description: "Get approval grant", Tags: approvalTags, Hidden: true, RateLimit: route.ReadLimit, Auth: approvalRead,
		Handler: func(ctx context.Context, req *grantIDReq) (*grantRes, error) {
			actor, err := h.requestActor(ctx, req.PolicyType, false, false)
			if err != nil {
				return nil, err
			}
			grant, err := h.svc.GetGrant(ctx, actor, req.PolicyType, req.GrantID)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &AuditEvent{Action: AuditGrantGet, PolicyType: req.PolicyType, ProjectID: grant.ProjectID, GrantID: grant.ID, Status: string(grant.Status)})
			return &grantRes{Grant: toGrant(&grant)}, nil
		},
	})
	registerTypeRoute(r, policyType, route.Route[revokeGrantReq, grantRes]{
		Method: http.MethodPost, Path: "/{policyType}/grants/{grantId}/revoke", OperationID: "revokeApprovalGrant",
		Description: "Revoke approval grant", Tags: approvalTags, Hidden: true, RateLimit: route.WriteLimit, Auth: approvalRead,
		Handler: func(ctx context.Context, req *revokeGrantReq) (*grantRes, error) {
			actor, err := h.requestActor(ctx, req.PolicyType, false, true)
			if err != nil {
				return nil, err
			}
			result, request, err := h.svc.RevokeGrant(ctx, actor, req.PolicyType, req.GrantID, req.Body.RevocationReason)
			if err != nil {
				return nil, err
			}
			grant := result.Record()
			h.audit.Record(ctx, actor, &AuditEvent{Action: AuditGrantRevoke, PolicyType: req.PolicyType, ProjectID: grant.ProjectID, GrantID: grant.ID, Reason: req.Body.RevocationReason, Request: request})
			return &grantRes{Grant: toGrant(&grant)}, nil
		},
	})
	registerTypeRoute(r, policyType, route.Route[checkMatchReq, checkMatchRes]{
		Method: http.MethodPost, Path: "/{policyType}/check-policy-match", OperationID: "checkApprovalPolicyMatch",
		Description: "Check if a resource path matches any approval policy and if the user has an active grant",
		Tags:        approvalTags, Hidden: true, RateLimit: route.ReadLimit, Auth: approvalManage,
		Handler: h.checkMatch,
	})
}

func (h *Handler) checkMatch(ctx context.Context, req *checkMatchReq) (*checkMatchRes, error) {
	actor, err := h.requestActor(ctx, req.PolicyType, false, false)
	if err != nil {
		return nil, err
	}
	inputs, err := parseMatchInputs(req.PolicyType, req.Body.Inputs)
	if err != nil {
		return nil, err
	}
	match, err := h.svc.CheckPolicyMatch(ctx, actor, req.PolicyType, req.Body.ProjectID, inputs)
	if err != nil {
		return nil, err
	}
	res := &checkMatchRes{RequiresApproval: match.RequiresApproval, HasActiveGrant: match.HasActiveGrant}
	if req.PolicyType == "pam-access" && len(match.MaxAccessDuration) != 0 {
		res.Constraints = &matchConstraints{AccessDuration: matchDuration{Max: match.MaxAccessDuration}}
	}
	return res, nil
}

func parseMatchInputs(policyType string, raw json.RawMessage) (json.RawMessage, error) {
	in, err := inputObject(raw, "inputs")
	if err != nil {
		return nil, err
	}
	switch policyType {
	case "pam-access":
		if err := in.uuid("accountId", true); err != nil {
			return nil, err
		}
		if err := in.uuid("folderId", false); err != nil {
			return nil, err
		}
		if err := in.enum("accessType", "session", "credential"); err != nil {
			return nil, err
		}
		if _, exists := in.values["accessType"]; !exists {
			in.values["accessType"] = "session"
		}
	case "cert-code-signing":
		for _, field := range []string{"signerId", "approvalPolicyId"} {
			if err := in.uuid(field, true); err != nil {
				return nil, err
			}
		}
	case "cert-request":
		if _, err := in.string("profileName", true); err != nil {
			return nil, err
		}
		if err := in.uuid("applicationId", false); err != nil {
			return nil, err
		}
		if err := in.enum("operation", "issuance", "renewal"); err != nil {
			return nil, err
		}
	case "cert-revocation", "cert-deletion":
		profile, err := in.string("profileName", true)
		if err != nil {
			return nil, err
		}
		trimmed := strings.TrimSpace(*profile)
		if n := textLength(trimmed); n < 1 || n > 255 {
			return nil, in.invalid("profileName", "Must be between 1 and 255 characters")
		}
		in.values["profileName"] = trimmed
		if err := in.uuid("applicationId", true); err != nil {
			return nil, err
		}
	default:
		return raw, nil
	}
	return json.Marshal(in.values)
}
