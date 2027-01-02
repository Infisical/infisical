package service

import (
	"context"
	"slices"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// SigningRequests opens, lists and withdraws signing approval requests on a signer. The approvals domain owns them.
type SigningRequests interface {
	// FindRequestScope returns the scope id of an approval request, and found false when the request does not exist.
	FindRequestScope(ctx context.Context, requestID uuid.UUID) (scopeID *uuid.UUID, found bool, err error)
	// WithdrawSigningRequest cancels a pending signing request or revokes the access an approved one granted.
	WithdrawSigningRequest(ctx context.Context, actor *auth.Identity, requestID uuid.UUID) error
	// ListPendingSigningRequests lists the actor's pending signing requests in the project.
	ListPendingSigningRequests(ctx context.Context, actor *auth.Identity, projectID string) ([]models.SigningApproval, error)
	// OpenSigningRequest opens a pending request on the signer's policy and tells its approvers.
	OpenSigningRequest(ctx context.Context, in *OpenSigningRequestInput) (*models.SigningApproval, error)
	// PreApproveSigning records an approved request with its grant.
	PreApproveSigning(ctx context.Context, in *OpenSigningRequestInput, grant models.GrantSpec) (*PreApproval, error)
}

// OpenSigningRequestInput is a signing request on a signer's approval policy.
type OpenSigningRequestInput struct {
	ProjectID string
	OrgID     uuid.UUID
	Data      models.SigningRequestData
	Requester models.Requester
}

// PreApproval is a pre-approved request and its grant, as the approvals domain renders them.
type PreApproval struct {
	RequestID uuid.UUID
	Request   []byte
	Grant     []byte
}

func actorRef(actor *auth.Identity) models.MemberRef {
	if actor.Actor == auth.ActorTypeIdentity {
		return models.MemberRef{Kind: models.MemberIdentity, ID: actor.ActorID}
	}
	return models.MemberRef{Kind: models.MemberUser, ID: actor.ActorID}
}

func (s *Service) requester(ctx context.Context, ref models.MemberRef) (models.Requester, error) {
	details, err := s.deps.Store.ActorDetails(ctx, ref.Kind, []uuid.UUID{ref.ID})
	if err != nil {
		return models.Requester{}, err
	}
	return models.RequesterFromDetails(ref, details[ref.ID]), nil
}

// RequestToSignInput is an operator's request for signing access.
type RequestToSignInput struct {
	Justification string
	Limits        models.SigningLimits
	Scope         *models.RequestedScope
	IPAddress     string
}

// RequestToSign opens a signing request on the signer's approval policy, or returns the requester's pending request
// that already asks for the same scoped access.
func (s *Service) RequestToSign(ctx context.Context, actor *auth.Identity, signerID uuid.UUID, in *RequestToSignInput) (*models.Signer, *models.SigningApproval, error) {
	signer, policyID, err := s.authorizePolicy(ctx, actor, signerID, models.ActionRequestSign)
	if err != nil {
		return nil, nil, err
	}
	policy, err := s.deps.Approvals.FindSigningPolicy(ctx, policyID)
	if err != nil {
		return nil, nil, err
	}
	if policy == nil || !policy.HasSteps() {
		return nil, nil, errutil.BadRequest("This signer does not require approval. You can sign directly.")
	}
	if err := models.AssertLimitsRequested(in.Limits); err != nil {
		return nil, nil, err
	}
	limits, err := policy.ResolveLimits(in.Limits)
	if err != nil {
		return nil, nil, err
	}
	scope := in.Scope.Resolve(actor.Actor == auth.ActorTypeIdentity, in.IPAddress)
	data := models.NewSigningRequestData(signer, policyID, in.Justification, limits, scope)
	if scope != nil {
		pending, err := s.deps.SigningRequests.ListPendingSigningRequests(ctx, actor, signer.ProjectID())
		if err != nil {
			return nil, nil, err
		}
		if duplicate := models.FindDuplicateRequest(pending, &data); duplicate != nil {
			return signer, duplicate, nil
		}
	}
	requester, err := s.requester(ctx, actorRef(actor))
	if err != nil {
		return nil, nil, err
	}
	approval, err := s.deps.SigningRequests.OpenSigningRequest(ctx, &OpenSigningRequestInput{
		ProjectID: signer.ProjectID(), OrgID: actor.OrgID, Data: data, Requester: requester,
	})
	if err != nil {
		return nil, nil, err
	}
	return signer, approval, nil
}

// PreApproveInput grants a signer member signing access without a review.
type PreApproveInput struct {
	GranteeUserID     *uuid.UUID
	GranteeIdentityID *uuid.UUID
	Justification     string
	Limits            models.SigningLimits
	Scope             *models.SigningScope
}

// PreApprove records an approved signing request for a signer member and issues its grant.
func (s *Service) PreApprove(ctx context.Context, actor *auth.Identity, signerID uuid.UUID, in *PreApproveInput) (*models.Signer, *PreApproval, error) {
	signer, policyID, err := s.authorizePolicy(ctx, actor, signerID, models.ActionPreApprove)
	if err != nil {
		return nil, nil, err
	}
	if in.GranteeUserID == nil && in.GranteeIdentityID == nil {
		return nil, nil, errutil.BadRequest("granteeUserId or granteeIdentityId is required.")
	}
	if err := models.AssertLimitsRequested(in.Limits); err != nil {
		return nil, nil, err
	}
	policy, err := s.deps.Approvals.FindSigningPolicy(ctx, policyID)
	if err != nil {
		return nil, nil, err
	}
	if policy == nil {
		return nil, nil, errutil.NotFound("Policy for signer '%s' has been removed.", signer.Name())
	}
	limits, err := policy.ResolveLimits(in.Limits)
	if err != nil {
		return nil, nil, err
	}
	scope := in.Scope.Normalize()
	grantee := models.MemberRef{Kind: models.MemberIdentity}
	if in.GranteeUserID != nil {
		grantee = models.MemberRef{Kind: models.MemberUser, ID: *in.GranteeUserID}
	} else {
		grantee.ID = *in.GranteeIdentityID
	}
	roles, err := s.granteeRoles(ctx, signer, grantee)
	if err != nil {
		return nil, nil, err
	}
	if err := roles.AssertCanBeGranted(); err != nil {
		return nil, nil, err
	}
	requester, err := s.requester(ctx, grantee)
	if err != nil {
		return nil, nil, err
	}
	requester.UserID, requester.IdentityID = in.GranteeUserID, in.GranteeIdentityID
	data := models.NewSigningRequestData(signer, policyID, in.Justification, limits, scope)
	result, err := s.deps.SigningRequests.PreApproveSigning(ctx, &OpenSigningRequestInput{
		ProjectID: signer.ProjectID(), OrgID: actor.OrgID, Data: data, Requester: requester,
	}, models.PreApprovalGrant(signer, limits, scope, s.deps.Now()))
	if err != nil {
		return nil, nil, err
	}
	return signer, result, nil
}

// granteeRoles reads the roles a user or identity holds on the signer, directly or through its groups.
func (s *Service) granteeRoles(ctx context.Context, signer *models.Signer, grantee models.MemberRef) (models.GranteeRoles, error) {
	members, err := s.deps.Store.ListMembers(ctx, signer.ProjectID(), signer.ID())
	if err != nil {
		return nil, err
	}
	var roles models.GranteeRoles
	var groupIDs []uuid.UUID
	for _, m := range members {
		switch {
		case m.ActorGroupID != nil:
			groupIDs = append(groupIDs, *m.ActorGroupID)
		case grantee.Kind == models.MemberUser && m.ActorUserID != nil && *m.ActorUserID == grantee.ID,
			grantee.Kind == models.MemberIdentity && m.ActorIdentityID != nil && *m.ActorIdentityID == grantee.ID:
			roles = append(roles, m.Role)
		}
	}
	if len(groupIDs) == 0 {
		return roles, nil
	}
	groupMembers, err := s.deps.Store.GroupMembers(ctx, grantee.Kind, groupIDs)
	if err != nil {
		return nil, err
	}
	var granteeGroups []uuid.UUID
	for _, gm := range groupMembers {
		if gm.MemberID == grantee.ID {
			granteeGroups = append(granteeGroups, gm.GroupID)
		}
	}
	for _, m := range members {
		if m.ActorGroupID != nil && slices.Contains(granteeGroups, *m.ActorGroupID) {
			roles = append(roles, m.Role)
		}
	}
	return roles, nil
}

// UpdateApprovalPolicy replaces the signer's approval steps and limits and returns the policy as stored.
func (s *Service) UpdateApprovalPolicy(ctx context.Context, actor *auth.Identity, signerID uuid.UUID, change *models.PolicyChange) (*models.Signer, *models.ApprovalPolicy, error) {
	signer, policyID, err := s.authorizePolicy(ctx, actor, signerID, models.ActionManagePolicy)
	if err != nil {
		return nil, nil, err
	}
	if len(change.Steps) > 0 {
		if err := change.AssertWindowParses(); err != nil {
			return nil, nil, err
		}
		members, err := s.deps.Store.ListMembers(ctx, signer.ProjectID(), signer.ID())
		if err != nil {
			return nil, nil, err
		}
		if err := change.AssertApproversEligible(members); err != nil {
			return nil, nil, err
		}
		if err := change.AssertStepsValid(); err != nil {
			return nil, nil, err
		}
	}
	err = s.deps.Approvals.ChangeSigningPolicy(ctx, policyID, change.PolicySteps(), change.MaxSignings, change.MaxWindowDuration)
	if err != nil {
		return nil, nil, err
	}
	policy, err := s.GetApprovalPolicy(ctx, actor, signerID)
	if err != nil {
		return nil, nil, err
	}
	return signer, policy, nil
}
