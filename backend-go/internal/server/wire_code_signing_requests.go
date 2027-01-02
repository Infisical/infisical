package server

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	csmodels "github.com/infisical/api/internal/domain/certificates/codesigning/models"
	csservice "github.com/infisical/api/internal/domain/certificates/codesigning/service"
	approvalsmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	approvalsservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalsstore "github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type approvalTime time.Time

func (t approvalTime) MarshalJSON() ([]byte, error) {
	return json.Marshal(time.Time(t).UTC().Format("2006-01-02T15:04:05.000Z"))
}

func approvalTimePtr(t *time.Time) *approvalTime { return (*approvalTime)(t) }

type approvalDecisionRecord struct {
	ID             string                   `json:"id"`
	StepID         string                   `json:"stepId"`
	ApproverUserID string                   `json:"approverUserId"`
	Decision       approvalsmodels.Decision `json:"decision"`
	Comment        *string                  `json:"comment"`
	CreatedAt      *approvalTime            `json:"createdAt"`
}

type approverRecord struct {
	Type approvalsmodels.ApproverType `json:"type"`
	ID   string                       `json:"id"`
}

type approvalStepRecord struct {
	ID                string                     `json:"id"`
	RequestID         string                     `json:"requestId"`
	StepNumber        int                        `json:"stepNumber"`
	Name              *string                    `json:"name"`
	Status            approvalsmodels.StepStatus `json:"status"`
	RequiredApprovals int                        `json:"requiredApprovals"`
	NotifyApprovers   bool                       `json:"notifyApprovers"`
	StartedAt         *approvalTime              `json:"startedAt"`
	CompletedAt       *approvalTime              `json:"completedAt"`
	Approvers         []approverRecord           `json:"approvers"`
	Approvals         []approvalDecisionRecord   `json:"approvals"`
}

type approvalRequestPayload struct {
	Version int             `json:"version"`
	Data    json.RawMessage `json:"requestData"`
}

// approvalRequestRecord is the approvals domain's JSON of a request (ApprovalRequest.toJSON in the TS backend).
type approvalRequestRecord struct {
	RequesterID          *string                       `json:"requesterId"`
	MachineIdentityID    *string                       `json:"machineIdentityId"`
	RequesterName        string                        `json:"requesterName"`
	RequesterEmail       string                        `json:"requesterEmail"`
	ID                   string                        `json:"id"`
	ProjectID            string                        `json:"projectId"`
	OrganizationID       string                        `json:"organizationId"`
	PolicyID             *string                       `json:"policyId"`
	Type                 string                        `json:"type"`
	Status               approvalsmodels.RequestStatus `json:"status"`
	Justification        *string                       `json:"justification"`
	CurrentStep          int                           `json:"currentStep"`
	RequestData          approvalRequestPayload        `json:"requestData"`
	ExpiresAt            *approvalTime                 `json:"expiresAt"`
	ScopeType            *string                       `json:"scopeType"`
	ScopeID              *string                       `json:"scopeId"`
	AutoApprovedAt       *approvalTime                 `json:"autoApprovedAt"`
	AutoApprovalEvidence json.RawMessage               `json:"autoApprovalEvidence"`
	CreatedAt            approvalTime                  `json:"createdAt"`
	UpdatedAt            approvalTime                  `json:"updatedAt"`
	Steps                *[]approvalStepRecord         `json:"steps,omitempty"`
}

func renderApprovalRequest(request *approvalsmodels.Request, withSteps bool) approvalRequestRecord {
	r := request.Record()
	evidence := r.AutoApprovalEvidence
	if len(evidence) == 0 {
		evidence = json.RawMessage("null")
	}
	out := approvalRequestRecord{
		RequesterID: r.Requester.UserID, MachineIdentityID: r.Requester.MachineIdentityID, RequesterName: r.Requester.Name,
		RequesterEmail: r.Requester.Email, ID: r.ID, ProjectID: r.ProjectID, OrganizationID: r.OrganizationID, PolicyID: r.PolicyID,
		Type: r.Type, Status: r.Status, Justification: r.Justification, CurrentStep: r.CurrentStep,
		RequestData: approvalRequestPayload{Version: 1, Data: r.Payload}, ExpiresAt: approvalTimePtr(r.ExpiresAt),
		ScopeType: r.ScopeType, ScopeID: r.ScopeID, AutoApprovedAt: approvalTimePtr(r.AutoApprovedAt),
		AutoApprovalEvidence: evidence, CreatedAt: approvalTime(r.CreatedAt), UpdatedAt: approvalTime(r.UpdatedAt),
	}
	if !withSteps {
		return out
	}
	steps := make([]approvalStepRecord, 0, len(r.Steps))
	for i := range r.Steps {
		step := &r.Steps[i]
		rec := approvalStepRecord{
			ID: step.ID, RequestID: step.RequestID, StepNumber: step.StepNumber, Name: step.Name, Status: step.Status,
			RequiredApprovals: step.RequiredApprovals, NotifyApprovers: step.NotifyApprovers,
			StartedAt: approvalTimePtr(step.StartedAt), CompletedAt: approvalTimePtr(step.CompletedAt),
			Approvers: []approverRecord{}, Approvals: []approvalDecisionRecord{},
		}
		for _, a := range step.Approvers {
			rec.Approvers = append(rec.Approvers, approverRecord{Type: a.Type, ID: a.ID})
		}
		for _, d := range step.Approvals {
			rec.Approvals = append(rec.Approvals, approvalDecisionRecord{
				ID: d.ID, StepID: d.StepID, ApproverUserID: d.ApproverUserID, Decision: d.Decision, Comment: d.Comment,
				CreatedAt: approvalTimePtr(d.CreatedAt),
			})
		}
		steps = append(steps, rec)
	}
	out.Steps = &steps
	return out
}

type approvalGrantRecord struct {
	ID                       string                      `json:"id"`
	ProjectID                string                      `json:"projectId"`
	RequestID                *string                     `json:"requestId"`
	Type                     string                      `json:"type"`
	Status                   approvalsmodels.GrantStatus `json:"status"`
	Attributes               json.RawMessage             `json:"attributes"`
	GranteeUserID            *string                     `json:"granteeUserId"`
	GranteeMachineIdentityID *string                     `json:"granteeMachineIdentityId"`
	IsBreakGlass             bool                        `json:"isBreakGlass"`
	BypassReason             *string                     `json:"bypassReason"`
	CreatedAt                *approvalTime               `json:"createdAt"`
	ExpiresAt                *approvalTime               `json:"expiresAt"`
	RevokedAt                *approvalTime               `json:"revokedAt"`
	RevokedByUserID          *string                     `json:"revokedByUserId"`
	RevocationReason         *string                     `json:"revocationReason"`
}

func toSigningApproval(request *approvalsmodels.Request) (*csmodels.SigningApproval, error) {
	r := request.Record()
	record, err := json.Marshal(renderApprovalRequest(request, true))
	if err != nil {
		return nil, errutil.InternalServer("Failed to read the signing request").WithErrf("toSigningApproval(%s): %w", r.ID, err)
	}
	out := &csmodels.SigningApproval{ID: uuid.MustParse(r.ID), ScopeType: r.ScopeType, Record: record}
	if r.PolicyID != nil {
		if id, err := uuid.Parse(*r.PolicyID); err == nil {
			out.PolicyID = &id
		}
	}
	if r.ScopeID != nil {
		if id, err := uuid.Parse(*r.ScopeID); err == nil {
			out.ScopeID = &id
		}
	}
	// A payload that is not signing request data leaves Data empty, which matches no duplicate.
	_ = json.Unmarshal(r.Payload, &out.Data)
	return out, nil
}

func (a signerRequests) ListPendingSigningRequests(ctx context.Context, actor *auth.Identity, projectID string) ([]csmodels.SigningApproval, error) {
	pending, err := a.requests.ListPendingByRequester(ctx, string(approvalsmodels.PolicyTypeCertCodeSigning), projectID,
		approvalsstore.RequesterFilter{ID: actor.ActorID.String(), IsMachineIdentity: actor.Actor != auth.ActorTypeUser})
	if err != nil {
		return nil, err
	}
	out := make([]csmodels.SigningApproval, 0, len(pending))
	for _, request := range pending {
		approval, err := toSigningApproval(request)
		if err != nil {
			return nil, err
		}
		out = append(out, *approval)
	}
	return out, nil
}

func (a signerRequests) productRequest(ctx context.Context, in *csservice.OpenSigningRequestInput, withSteps bool) (*approvalsservice.ProductRequestInput, error) {
	payload, err := json.Marshal(in.Data)
	if err != nil {
		return nil, errutil.InternalServer("Failed to open the signing request").WithErrf("signerRequests.productRequest: %w", err)
	}
	scopeType, scopeID := csmodels.SignerApprovalScope, in.Data.SignerID.String()
	policy := approvalsmodels.RequestPolicy{
		ID: in.Data.ApprovalPolicyID.String(), Type: string(approvalsmodels.PolicyTypeCertCodeSigning), ScopeType: &scopeType, ScopeID: &scopeID,
	}
	if withSteps {
		stored, err := a.policies.FindByID(ctx, policy.ID)
		if err != nil {
			return nil, err
		}
		if stored == nil {
			return nil, errutil.NotFound("Policy for signer '%s' has been removed.", in.Data.SignerName)
		}
		policy.Steps = stored.Steps()
	}
	requester := approvalsmodels.Requester{Name: in.Requester.Name, Email: in.Requester.Email}
	if id := in.Requester.UserID; id != nil {
		value := id.String()
		requester.UserID = &value
	}
	if id := in.Requester.IdentityID; id != nil {
		value := id.String()
		requester.MachineIdentityID = &value
	}
	justification := in.Data.Justification
	return &approvalsservice.ProductRequestInput{
		ProjectID: in.ProjectID, OrganizationID: in.OrgID.String(), Policy: policy, Requester: requester,
		Payload: payload, Justification: &justification,
	}, nil
}

func (a signerRequests) OpenSigningRequest(ctx context.Context, in *csservice.OpenSigningRequestInput) (*csmodels.SigningApproval, error) {
	input, err := a.productRequest(ctx, in, true)
	if err != nil {
		return nil, err
	}
	created, err := Resolve[*approvalsservice.Service](a.w, "platform/approvals").OpenRequestFromPolicy(ctx, input)
	if err != nil {
		return nil, err
	}
	return toSigningApproval(created)
}

func (a signerRequests) PreApproveSigning(ctx context.Context, in *csservice.OpenSigningRequestInput, grant csmodels.GrantSpec) (*csservice.PreApproval, error) {
	input, err := a.productRequest(ctx, in, false)
	if err != nil {
		return nil, err
	}
	request, issued, err := Resolve[*approvalsservice.Service](a.w, "platform/approvals").
		PreApprove(ctx, input, approvalsservice.GrantSpec{Attributes: grant.Attributes, ExpiresAt: grant.ExpiresAt})
	if err != nil {
		return nil, err
	}
	g := issued.Record()
	requestJSON, err := json.Marshal(renderApprovalRequest(request, false))
	if err != nil {
		return nil, errutil.InternalServer("Failed to read the signing request").WithErrf("signerRequests.PreApproveSigning: %w", err)
	}
	grantJSON, err := json.Marshal(approvalGrantRecord{
		ID: g.ID, ProjectID: g.ProjectID, RequestID: g.RequestID, Type: g.Type, Status: g.Status, Attributes: g.Attributes,
		GranteeUserID: g.GranteeUserID, GranteeMachineIdentityID: g.GranteeMachineIdentityID, IsBreakGlass: g.IsBreakGlass,
		BypassReason: g.BypassReason, CreatedAt: approvalTimePtr(g.CreatedAt), ExpiresAt: approvalTimePtr(g.ExpiresAt),
		RevokedAt: approvalTimePtr(g.RevokedAt), RevokedByUserID: g.RevokedByUserID, RevocationReason: g.RevocationReason,
	})
	if err != nil {
		return nil, errutil.InternalServer("Failed to read the signing grant").WithErrf("signerRequests.PreApproveSigning: %w", err)
	}
	return &csservice.PreApproval{RequestID: uuid.MustParse(request.ID()), Request: requestJSON, Grant: grantJSON}, nil
}
