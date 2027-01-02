package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Approvals reads a signer's approval policy and withdraws the signer's signing requests. The approvals domain
// owns both.
type Approvals interface {
	// FindSigningPolicy returns nil when the policy no longer exists.
	FindSigningPolicy(ctx context.Context, policyID uuid.UUID) (*models.ApprovalPolicy, error)
	// FindRequestScope returns the scope id of an approval request, and found false when the request does not exist.
	FindRequestScope(ctx context.Context, requestID uuid.UUID) (scopeID *uuid.UUID, found bool, err error)
	// WithdrawSigningRequest cancels a pending signing request or revokes the access an approved one granted.
	WithdrawSigningRequest(ctx context.Context, actor *auth.Identity, requestID uuid.UUID) error
}

// authorizePolicy loads a signer that has an approval policy and asserts the action on it, in the TS order:
// lookup, approval policy check, then permission.
func (s *Service) authorizePolicy(ctx context.Context, actor *auth.Identity, signerID uuid.UUID, action models.Action) (*models.Signer, uuid.UUID, error) {
	signer, err := s.findSigner(ctx, actor, signerID)
	if err != nil {
		return nil, uuid.Nil, err
	}
	policyID, err := signer.RequireApprovalPolicy()
	if err != nil {
		return nil, uuid.Nil, err
	}
	perm, err := s.permission(ctx, actor, signer)
	if err != nil {
		return nil, uuid.Nil, err
	}
	if err := perm.Assert(action); err != nil {
		return nil, uuid.Nil, err
	}
	return signer, policyID, nil
}

// GetApprovalPolicy returns the approval policy that gates signing with the signer.
func (s *Service) GetApprovalPolicy(ctx context.Context, actor *auth.Identity, signerID uuid.UUID) (*models.ApprovalPolicy, error) {
	signer, policyID, err := s.authorizePolicy(ctx, actor, signerID, models.ActionRead)
	if err != nil {
		return nil, err
	}
	policy, err := s.deps.Approvals.FindSigningPolicy(ctx, policyID)
	if err != nil {
		return nil, err
	}
	if policy == nil {
		return nil, errutil.NotFound("Policy for signer '%s' has been removed.", signer.Name())
	}
	return policy, nil
}

// ListRequestsInput filters and pages a signer's signing requests. A nil Statuses lists every request.
type ListRequestsInput struct {
	Statuses []models.RequestStatusFilter
	Offset   int
	Limit    int
}

// ListRequests returns a page of the signer's signing approval requests, newest first, and how many match.
func (s *Service) ListRequests(ctx context.Context, actor *auth.Identity, signerID uuid.UUID, in *ListRequestsInput) ([]models.SignerRequest, int, error) {
	signer, _, err := s.authorizePolicy(ctx, actor, signerID, models.ActionRead)
	if err != nil {
		return nil, 0, err
	}
	statuses := models.AccessStatuses(in.Statuses)
	requests, err := s.deps.Store.ListRequests(ctx, signer.ProjectID(), signer.ID(), &store.RequestQuery{
		Offset: in.Offset, Limit: in.Limit, AccessStatuses: statuses,
	})
	if err != nil {
		return nil, 0, err
	}
	total, err := s.deps.Store.CountRequests(ctx, signer.ProjectID(), signer.ID(), statuses)
	if err != nil {
		return nil, 0, err
	}
	return requests, total, nil
}

// RevokeRequest withdraws one of the signer's signing requests and returns the signer.
func (s *Service) RevokeRequest(ctx context.Context, actor *auth.Identity, signerID, requestID uuid.UUID) (*models.Signer, error) {
	signer, _, err := s.authorizePolicy(ctx, actor, signerID, models.ActionRevokeRequest)
	if err != nil {
		return nil, err
	}
	scopeID, found, err := s.deps.Approvals.FindRequestScope(ctx, requestID)
	if err != nil {
		return nil, err
	}
	if !found || scopeID == nil || *scopeID != signer.ID() {
		return nil, errutil.NotFound("Request '%s' not found on this signer.", requestID)
	}
	if err := s.deps.Approvals.WithdrawSigningRequest(ctx, actor, requestID); err != nil {
		return nil, err
	}
	return signer, nil
}
