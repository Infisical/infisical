package service

import (
	"context"
	"errors"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var errCompletedConcurrently = errors.New("approval would complete without a prepared grant")

const stepAdvanced = "This request moved to its next approval step while you were reviewing it. Reload it and try again."

type DecisionResult struct {
	Request               *models.Request
	Grant                 *models.Grant
	BypassedApproverCount int
}

func assertNotScopeNarrowed(actor *auth.Identity) error {
	if actor.OAuthScopes != nil {
		return errutil.Forbidden("An OAuth application with scoped access cannot approve, reject, or bypass approval requests. Sign in to Infisical to review this request.")
	}
	return nil
}

func namedEntries(reviewer models.ApproverIdentity, approvers []models.Approver) []models.Approver {
	var named []models.Approver
	for _, entry := range approvers {
		if reviewer.IsNamedIn([]models.Approver{entry}) {
			named = append(named, entry)
		}
	}
	return named
}

func filterReviewers(ctx context.Context, tx *pgtx.Tx, t *Type, target ScopeTarget, named []models.Approver) ([]models.Approver, error) {
	if t.FilterReviewers != nil {
		return t.FilterReviewers(ctx, tx, target, named)
	}
	if t.FilterActiveApprovers != nil {
		if tx != nil {
			return nil, errutil.NotImplemented("Transactional reviewer access is not available for %s yet", t.Name)
		}
		return t.FilterActiveApprovers(ctx, target, named)
	}
	return named, nil
}

type accessLoss int

const (
	reviewerActive accessLoss = iota
	policyGone
	leftPolicy
	noLiveEntry
)

func findAccessLoss(ctx context.Context, policies store.PolicyStore, tx *pgtx.Tx, t *Type, target ScopeTarget, reviewer models.ApproverIdentity, approvers []models.Approver) (accessLoss, error) {
	if t.RequireCurrentPolicy {
		current, err := policies.ListByScope(ctx, store.PolicyFilter{Type: t.Name, ProjectID: target.ProjectID, Scope: store.ScopeFilter{Type: target.ScopeType, ID: target.ScopeID}, Primary: true})
		if err != nil {
			return reviewerActive, err
		}
		if len(current) == 0 {
			return policyGone, nil
		}
		if !reviewer.IsNamedIn(current[0].AllApprovers()) {
			return leftPolicy, nil
		}
	}
	named := namedEntries(reviewer, approvers)
	if len(named) == 0 {
		return noLiveEntry, nil
	}
	active, err := filterReviewers(ctx, tx, t, target, named)
	if err != nil {
		return reviewerActive, err
	}
	if len(active) == 0 {
		return noLiveEntry, nil
	}
	return reviewerActive, nil
}

func isActiveReviewer(ctx context.Context, policies store.PolicyStore, tx *pgtx.Tx, t *Type, target ScopeTarget, reviewer models.ApproverIdentity, approvers []models.Approver) (bool, error) {
	loss, err := findAccessLoss(ctx, policies, tx, t, target, reviewer, approvers)
	return loss == reviewerActive && err == nil, err
}

func assertCanReviewStep(ctx context.Context, policies store.PolicyStore, tx *pgtx.Tx, t *Type, request *models.Request, actor *auth.Identity, reviewer models.ApproverIdentity) error {
	if err := assertNotScopeNarrowed(actor); err != nil {
		return err
	}
	if err := request.AssertCurrentStepNamesApprover(reviewer); err != nil {
		return err
	}
	target := requestTarget(request)
	loss, err := findAccessLoss(ctx, policies, tx, t, target, reviewer, request.CurrentStepApprovers())
	if err != nil || loss == reviewerActive {
		return err
	}
	if loss == policyGone && t.PolicyGoneRefusal != "" {
		return errutil.Forbidden("%s", t.PolicyGoneRefusal)
	}
	if loss == noLiveEntry && t.GroupLostAccessRefusal != "" {
		own, err := filterReviewers(ctx, tx, t, target, []models.Approver{models.UserApprover(reviewer.UserID())})
		if err != nil {
			return err
		}
		if len(own) > 0 {
			return errutil.Forbidden("%s", t.GroupLostAccessRefusal)
		}
	}
	message := t.ReviewRefusal
	if message == "" {
		message = insufficientPrivileges
	}
	return errutil.Forbidden("%s", message)
}

func (s *Service) loadForDecision(ctx context.Context, actor *auth.Identity, policyType, requestID string) (*models.Request, error) {
	if err := assertNotScopeNarrowed(actor); err != nil {
		return nil, err
	}
	request, err := s.deps.Stores.Requests.FindByIDPrimary(ctx, requestID)
	if err != nil {
		return nil, err
	}
	if request == nil {
		return nil, errutil.Forbidden("Request not found")
	}
	if !request.IsOfType(policyType) {
		return nil, errutil.BadRequest("Request type mismatch: expected %s, got %s", policyType, request.Type())
	}
	if err := s.assertOrgMember(ctx, actor, request.OrganizationID()); err != nil {
		return nil, err
	}
	return request, nil
}

func (s *Service) expireAndRefuse(ctx context.Context, requestID string) error {
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		request, err := st.Requests.FindByIDForUpdate(ctx, requestID)
		if err != nil || request == nil || !request.IsPending() {
			return err
		}
		if err := request.Expire(s.deps.Now()); err != nil {
			return err
		}
		saved, err := st.Requests.Save(ctx, request)
		if err != nil {
			return err
		}
		t, err := s.types.get(request.Type())
		if err != nil {
			return err
		}
		return emitRequestEvent(ctx, tx, t, RequestExpired, saved)
	})
	if err != nil {
		return err
	}
	return errutil.BadRequest("Request has expired")
}

func (s *Service) ApproveRequest(ctx context.Context, actor *auth.Identity, policyType, requestID string, comment *string) (DecisionResult, error) {
	result, err := s.approveRequest(ctx, actor, policyType, requestID, comment)
	if !errors.Is(err, errCompletedConcurrently) {
		return result, err
	}
	result, err = s.approveRequest(ctx, actor, policyType, requestID, comment)
	if errors.Is(err, errCompletedConcurrently) {
		return DecisionResult{}, errutil.Conflict("This request changed while you were approving it. Review it again and retry.")
	}
	return result, err
}

func (s *Service) approveRequest(ctx context.Context, actor *auth.Identity, policyType, requestID string, comment *string) (DecisionResult, error) {
	request, err := s.loadForDecision(ctx, actor, policyType, requestID)
	if err != nil {
		return DecisionResult{}, err
	}
	if request.IsExpired(s.deps.Now()) {
		return DecisionResult{}, s.expireAndRefuse(ctx, requestID)
	}
	reviewer, err := s.reviewer(ctx, actor, nil)
	if err != nil {
		return DecisionResult{}, err
	}
	if err := request.AssertPending(); err != nil {
		return DecisionResult{}, err
	}
	if err := request.AssertHasCurrentStep(); err != nil {
		return DecisionResult{}, err
	}
	t, err := s.types.get(policyType)
	if err != nil {
		return DecisionResult{}, err
	}
	if t.CanSelfApprove != nil && request.Requester().Is(actor.ActorID.String(), false) {
		if err := t.CanSelfApprove(ctx, request); err != nil {
			return DecisionResult{}, err
		}
	}
	if err := assertCanReviewStep(ctx, s.deps.Stores.Policies, nil, t, request, actor, reviewer); err != nil {
		return DecisionResult{}, err
	}
	if t.ValidateRequest != nil {
		if err := t.ValidateRequest(ctx, request); err != nil {
			return DecisionResult{}, err
		}
	}
	if request.CurrentStepHasDecisionFrom(actor.ActorID.String()) {
		return DecisionResult{}, errutil.BadRequest("You have already approved this request")
	}
	var spec *GrantSpec
	if t.PrepareGrant != nil {
		completes, err := request.CompletesWithNextApproval()
		if err != nil {
			return DecisionResult{}, err
		}
		if completes {
			prepared, err := t.PrepareGrant(ctx, request, nil)
			if err != nil {
				return DecisionResult{}, err
			}
			spec = &prepared
		}
	}
	var result DecisionResult
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		locked, err := s.lockForDecision(ctx, &st, requestID)
		if err != nil {
			return err
		}
		reviewer, err := s.reviewerForStep(ctx, &st, tx, t, locked, request, actor)
		if err != nil {
			return err
		}
		outcome, err := locked.Approve(reviewer, comment, s.deps.Now())
		if err != nil {
			return err
		}
		if outcome.CompletesRequest() && t.PrepareGrant != nil && spec == nil {
			return errCompletedConcurrently
		}
		result.Request, err = st.Requests.Save(ctx, locked)
		if err != nil {
			return err
		}
		if !outcome.CompletesRequest() {
			if t.AnnounceEachStep && outcome.Kind == models.ReviewStepAdvanced {
				return emitRequestEvent(ctx, tx, t, RequestRequested, result.Request)
			}
			return nil
		}
		if spec != nil {
			result.Grant, err = s.issueGrant(ctx, &st, tx, t, result.Request, *spec, nil)
			if err != nil {
				return err
			}
		}
		return emitRequestEvent(ctx, tx, t, RequestApproved, result.Request)
	})
	if err != nil {
		return DecisionResult{}, err
	}
	if result.Request.Status() == models.RequestStatusApproved && t.PrepareGrant == nil && t.RunAfterCommit != nil {
		if err := t.RunAfterCommit(ctx, actor, result.Request); err != nil {
			return DecisionResult{}, err
		}
	}
	return result, nil
}

func (s *Service) lockForDecision(ctx context.Context, st *store.Stores, requestID string) (*models.Request, error) {
	locked, err := st.Requests.FindByIDForUpdate(ctx, requestID)
	if err != nil {
		return nil, err
	}
	if locked == nil {
		return nil, errutil.BadRequest("Request is not pending")
	}
	if err := locked.AssertDecidable(s.deps.Now()); err != nil {
		return nil, err
	}
	return locked, nil
}

func (s *Service) reviewerForStep(ctx context.Context, st *store.Stores, tx *pgtx.Tx, t *Type, locked, checked *models.Request, actor *auth.Identity) (models.ApproverIdentity, error) {
	if locked.CurrentStepNumber() != checked.CurrentStepNumber() {
		return models.ApproverIdentity{}, errutil.BadRequest(stepAdvanced)
	}
	reviewer, err := s.reviewer(ctx, actor, tx)
	if err != nil {
		return models.ApproverIdentity{}, err
	}
	return reviewer, assertCanReviewStep(ctx, st.Policies, tx, t, locked, actor, reviewer)
}

func (s *Service) issueGrant(ctx context.Context, st *store.Stores, tx *pgtx.Tx, t *Type, request *models.Request, spec GrantSpec, reason *string) (*models.Grant, error) {
	grant, err := st.Grants.Create(ctx, models.IssueGrant(request, spec.Attributes, spec.ExpiresAt, reason, s.deps.Now()))
	if err != nil {
		return nil, err
	}
	if t.ApplyGrantInTx != nil {
		if err := t.ApplyGrantInTx(ctx, tx, request, grant); err != nil {
			return nil, err
		}
	}
	return grant, nil
}

func (s *Service) RejectRequest(ctx context.Context, actor *auth.Identity, policyType, requestID string, comment *string) (*models.Request, error) {
	request, err := s.loadForDecision(ctx, actor, policyType, requestID)
	if err != nil {
		return nil, err
	}
	if err := request.AssertPending(); err != nil {
		return nil, err
	}
	if request.IsExpired(s.deps.Now()) {
		return nil, s.expireAndRefuse(ctx, requestID)
	}
	if err := request.AssertHasCurrentStep(); err != nil {
		return nil, err
	}
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, err
	}
	self := t.RequesterCanReject && request.Requester().Is(actor.ActorID.String(), false)
	if !self {
		reviewer, err := s.reviewer(ctx, actor, nil)
		if err != nil {
			return nil, err
		}
		if err := assertCanReviewStep(ctx, s.deps.Stores.Policies, nil, t, request, actor, reviewer); err != nil {
			return nil, err
		}
	}
	var rejected *models.Request
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		locked, err := s.lockForDecision(ctx, &st, requestID)
		if err != nil {
			return err
		}
		if self {
			_, err = locked.RejectAsRequester(actor.ActorID.String(), comment, s.deps.Now())
		} else {
			reviewer, reviewErr := s.reviewerForStep(ctx, &st, tx, t, locked, request, actor)
			if reviewErr != nil {
				return reviewErr
			}
			_, err = locked.Reject(reviewer, comment, s.deps.Now())
		}
		if err != nil {
			return err
		}
		rejected, err = st.Requests.Save(ctx, locked)
		if err != nil {
			return err
		}
		return emitRequestEvent(ctx, tx, t, RequestRejected, rejected)
	})
	if err != nil {
		return nil, err
	}
	if t.OnRejected != nil {
		if err := t.OnRejected(ctx, rejected); err != nil {
			return nil, err
		}
	}
	return rejected, nil
}

func (s *Service) BreakGlassRequest(ctx context.Context, actor *auth.Identity, policyType, requestID, bypassReason string) (DecisionResult, error) {
	request, err := s.loadForDecision(ctx, actor, policyType, requestID)
	if err != nil {
		return DecisionResult{}, err
	}
	t, err := s.types.get(policyType)
	if err != nil {
		return DecisionResult{}, err
	}
	if !t.SupportsBreakGlass {
		return DecisionResult{}, errutil.BadRequest("Bypassing approval is not supported for %s requests", policyType)
	}
	if request.IsExpired(s.deps.Now()) {
		return DecisionResult{}, s.expireAndRefuse(ctx, requestID)
	}
	var policy *models.Policy
	if id := request.PolicyID(); id != nil {
		policy, err = s.deps.Stores.Policies.FindByID(ctx, *id)
		if err != nil {
			return DecisionResult{}, err
		}
	}
	reviewer, err := s.reviewer(ctx, actor, nil)
	if err != nil {
		return DecisionResult{}, err
	}
	if policy == nil {
		return DecisionResult{}, errutil.BadRequest("Policy no longer exists; cannot evaluate break-glass")
	}
	allowed, err := canBreakGlass(ctx, t, request, policy, actor, reviewer)
	if err != nil {
		return DecisionResult{}, err
	}
	if !allowed {
		return DecisionResult{}, errutil.Forbidden("You are not permitted to bypass approval on this request")
	}
	reason, err := models.ParseBypassReason(bypassReason)
	if err != nil {
		return DecisionResult{}, err
	}
	if t.ValidateConstraints != nil {
		if err := t.ValidateConstraints(policy, request.Payload()); err != nil {
			return DecisionResult{}, err
		}
	}
	if t.PrepareGrant == nil {
		return DecisionResult{}, errutil.BadRequest("Bypassing approval is not supported for %s requests", policyType)
	}
	spec, err := t.PrepareGrant(ctx, request, &reason)
	if err != nil {
		return DecisionResult{}, err
	}
	result := DecisionResult{BypassedApproverCount: request.BypassedApproverCount()}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		locked, err := st.Requests.FindByIDForUpdate(ctx, requestID)
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.Forbidden("Request not found")
		}
		if err := locked.AssertDecidable(s.deps.Now()); err != nil {
			return err
		}
		if err := locked.Bypass(actor.ActorID.String(), s.deps.Now()); err != nil {
			return err
		}
		result.Request, err = st.Requests.Save(ctx, locked)
		if err != nil {
			return err
		}
		result.Grant, err = s.issueGrant(ctx, &st, tx, t, result.Request, spec, &reason)
		if err != nil {
			return err
		}
		return emitRequestEvent(ctx, tx, t, RequestBypassed, result.Request)
	})
	if err != nil {
		return DecisionResult{}, err
	}
	return result, nil
}

func canBreakGlass(ctx context.Context, t *Type, request *models.Request, policy *models.Policy, actor *auth.Identity, reviewer models.ApproverIdentity) (bool, error) {
	if actor.Actor != auth.ActorTypeUser || !request.Requester().Is(actor.ActorID.String(), false) {
		return false, nil
	}
	if t.CanBreakGlass != nil {
		return t.CanBreakGlass(ctx, actor, policy, request, reviewer)
	}
	return policy.AllowsBypassBy(reviewer), nil
}
