package service

import (
	"context"
	"encoding/json"
	"sort"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/auth"
)

// GrantedRequest is a request with the grant it produced, if any.
type GrantedRequest struct {
	Request *models.Request
	Grant   *models.Grant
}

// RosterStep is one approval step of a roster: how many approvals it needs and who can give them.
type RosterStep struct {
	RequiredApprovals int
	Approvers         []models.Approver
}

// ApproverRoster is who would review a request for a subject, and whether auto-approval alone can grant it.
type ApproverRoster struct {
	Steps            []RosterStep
	AutoApprovalOnly bool
	// AutoApprovalInputs are the inputs the matched policy's auto-approval asks the requester for.
	AutoApprovalInputs []models.AutoApprovalInput
}

// ListScopeRequests lists one scope's requests, newest first, for someone who can read the scope's policies.
func (s *Service) ListScopeRequests(ctx context.Context, actor *auth.Identity, policyType string, scope models.PolicyScope,
	scopeID string, status *models.RequestStatus, offset, limit int) ([]GrantedRequest, int, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, 0, err
	}
	target, err := s.resolveScope(ctx, t, scope, scopeID, actor.OrgID.String())
	if err != nil {
		return nil, 0, err
	}
	if err := s.assertCanManagePolicy(ctx, t, target, actor, models.PolicyActionRead); err != nil {
		return nil, 0, err
	}
	requests, err := s.deps.Stores.Requests.List(ctx, store.RequestFilter{
		Type: policyType, ProjectID: target.ProjectID, Status: status,
		Scope: store.ScopeFilter{Type: target.ScopeType, ID: target.ScopeID},
	})
	if err != nil {
		return nil, 0, err
	}
	sort.SliceStable(requests, func(i, j int) bool {
		return requests[i].Record().CreatedAt.After(requests[j].Record().CreatedAt)
	})
	total := len(requests)
	if offset > len(requests) {
		offset = len(requests)
	}
	requests = requests[offset:]
	if limit > 0 && limit < len(requests) {
		requests = requests[:limit]
	}
	page, err := s.attachGrants(ctx, requests)
	return page, total, err
}

// ListPendingForApprover lists the pending requests the actor can review now, optionally in one scope.
func (s *Service) ListPendingForApprover(ctx context.Context, actor *auth.Identity, policyType string, scope models.PolicyScope,
	projectID string, scopeID *string) ([]GrantedRequest, error) {
	pending, _, err := s.pendingForApprover(ctx, actor, policyType, scope, projectID, scopeID)
	if err != nil {
		return nil, err
	}
	return s.attachGrants(ctx, pending)
}

// CountPendingForApprover counts the pending requests the actor can review now, and reports whether the actor
// approves anything of this type in the project at all.
func (s *Service) CountPendingForApprover(ctx context.Context, actor *auth.Identity, policyType string, scope models.PolicyScope,
	projectID string) (count int, isApprover bool, err error) {
	pending, isApprover, err := s.pendingForApprover(ctx, actor, policyType, scope, projectID, nil)
	return len(pending), isApprover, err
}

func (s *Service) pendingForApprover(ctx context.Context, actor *auth.Identity, policyType string, scope models.PolicyScope,
	projectID string, scopeID *string) ([]*models.Request, bool, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, false, err
	}
	reviewer, err := s.reviewer(ctx, actor, nil)
	if err != nil {
		return nil, false, err
	}
	policies, err := s.deps.Stores.Policies.ListByScope(ctx, store.PolicyFilter{
		Type: policyType, ProjectID: projectID, Scope: scopeFilter(scope, nil),
	})
	if err != nil {
		return nil, false, err
	}
	if !namesApproverInAny(policies, reviewer) {
		return nil, false, nil
	}
	status := models.RequestStatusPending
	requests, err := s.deps.Stores.Requests.List(ctx, store.RequestFilter{
		Type: policyType, ProjectID: projectID, Status: &status, Scope: store.AnyScope(),
	})
	if err != nil {
		return nil, false, err
	}
	now := s.deps.Now()
	reviewable := make([]*models.Request, 0)
	for _, request := range requests {
		if scopeID != nil && (request.ScopeID() == nil || *request.ScopeID() != *scopeID) {
			continue
		}
		if requestedBy(request, actor) || request.IsExpired(now) || !request.CurrentStepNamesApprover(reviewer) {
			continue
		}
		active, err := isActiveReviewer(ctx, s.deps.Stores.Policies, nil, t, requestTarget(request), reviewer, request.CurrentStepApprovers())
		if err != nil {
			return nil, false, err
		}
		if active {
			reviewable = append(reviewable, request)
		}
	}
	return reviewable, true, nil
}

func namesApproverInAny(policies []*models.Policy, reviewer models.ApproverIdentity) bool {
	for _, policy := range policies {
		if reviewer.IsNamedIn(policy.AllApprovers()) {
			return true
		}
	}
	return false
}

// GetApproverRoster returns who would review the actor's request for inputs in one scope. A pending request for the
// same subject keeps the approvers it snapshotted, narrowed to those the live policy still names.
func (s *Service) GetApproverRoster(ctx context.Context, actor *auth.Identity, policyType string, scope models.PolicyScope,
	projectID, scopeID string, inputs json.RawMessage) (*ApproverRoster, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, err
	}
	policies, err := s.deps.Stores.Policies.ListByScope(ctx, store.PolicyFilter{
		Type: policyType, ProjectID: projectID, Scope: scopeFilter(scope, &scopeID),
	})
	if err != nil {
		return nil, err
	}
	var policy *models.Policy
	if len(policies) > 0 {
		policy = policies[0]
	}

	steps := make([]RosterStep, 0)
	live := make(map[models.Approver]bool)
	if policy != nil {
		for _, step := range policy.Steps() {
			steps = append(steps, RosterStep{RequiredApprovals: step.RequiredApprovals, Approvers: step.Approvers})
			for _, approver := range step.Approvers {
				live[approver] = true
			}
		}
	}

	pending, err := s.deps.Stores.Requests.ListPendingByRequester(ctx, policyType, projectID, store.RequesterFilter{
		ID: actor.ActorID.String(), IsMachineIdentity: actor.Actor == auth.ActorTypeIdentity,
	})
	if err != nil {
		return nil, err
	}
	for _, request := range pending {
		if t.MatchesGrant == nil || !t.MatchesGrant(request.Payload(), inputs) {
			continue
		}
		steps = steps[:0]
		for _, step := range request.Steps() {
			approvers := make([]models.Approver, 0, len(step.Approvers))
			for _, approver := range step.Approvers {
				if live[approver] {
					approvers = append(approvers, approver)
				}
			}
			steps = append(steps, RosterStep{RequiredApprovals: step.RequiredApprovals, Approvers: approvers})
		}
		break
	}

	roster := &ApproverRoster{Steps: steps, AutoApprovalInputs: []models.AutoApprovalInput{}}
	if policy == nil {
		return roster, nil
	}
	configs, err := s.AutoApprovalConfigs(ctx, policy)
	if err != nil {
		return nil, err
	}
	config := configs[policy.ID()]
	if !config.HasRules() {
		return roster, nil
	}
	roster.AutoApprovalInputs = append(roster.AutoApprovalInputs, config.Inputs...)
	hasApprovers := false
	for _, step := range steps {
		hasApprovers = hasApprovers || len(step.Approvers) > 0
	}
	roster.AutoApprovalOnly = !hasApprovers
	return roster, nil
}

func (s *Service) attachGrants(ctx context.Context, requests []*models.Request) ([]GrantedRequest, error) {
	out := make([]GrantedRequest, 0, len(requests))
	if len(requests) == 0 {
		return out, nil
	}
	ids := make([]string, 0, len(requests))
	for _, request := range requests {
		ids = append(ids, request.ID())
	}
	grants, err := s.deps.Stores.Grants.ListByRequestIDs(ctx, ids)
	if err != nil {
		return nil, err
	}
	byRequest := make(map[string]*models.Grant, len(grants))
	for _, grant := range grants {
		if id := grant.RequestID(); id != nil {
			byRequest[*id] = grant
		}
	}
	for _, request := range requests {
		out = append(out, GrantedRequest{Request: request, Grant: byRequest[request.ID()]})
	}
	return out, nil
}

// scopeFilter matches policies of one scope; project-wide policies are stored without a scope type.
func scopeFilter(scope models.PolicyScope, scopeID *string) store.ScopeFilter {
	if scope == models.PolicyScopeProject {
		return store.ScopeFilter{}
	}
	scopeType := string(scope)
	return store.ScopeFilter{Type: &scopeType, ID: scopeID}
}
