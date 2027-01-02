package service

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	insufficientPrivileges = "User has insufficient privileges"
	requestSubject         = "approval-requests"
)

type ScopeInput struct {
	Scope   models.PolicyScope
	ScopeID string
}

type CreateRequestInput struct {
	ScopeInput
	RequestData              json.RawMessage
	Justification            *string
	RequestDuration          string
	MachineIdentityID        *string
	RequesterName            string
	RequesterEmail           string
	SkipAutoApproval         bool
	SkipApproverNotification bool
}

type RequestView struct {
	Request                     *models.Request
	CanReview                   *bool
	CanBreakGlass               bool
	IsBreakGlass                bool
	BypassReason                *string
	ApproversCanNoLongerApprove *bool
}

func (s *Service) canProject(ctx context.Context, actor *auth.Identity, projectID, action, subject string) (bool, error) {
	if s.deps.ProjectAccess == nil {
		return false, errutil.NotImplemented("Approval project permissions are not available yet")
	}
	return s.deps.ProjectAccess.CanProject(ctx, actor, projectID, action, subject)
}

func assertAllowed(allowed bool, err error) error {
	if err != nil {
		return err
	}
	if !allowed {
		return errutil.Forbidden(insufficientPrivileges)
	}
	return nil
}

func (s *Service) assertOrgMember(ctx context.Context, actor *auth.Identity, orgID string) error {
	if s.deps.OrgAccess == nil {
		return errutil.NotImplemented("Approval organization permissions are not available yet")
	}
	return s.deps.OrgAccess.AssertOrgMember(ctx, actor, orgID)
}

func (s *Service) CreateRequest(ctx context.Context, actor *auth.Identity, policyType string, in *CreateRequestInput) (*models.Request, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, err
	}
	target, err := s.resolveScope(ctx, t, in.Scope, in.ScopeID, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if t.AssertCanCreate == nil {
		if t.AssertCanSubmit != nil {
			err = t.AssertCanSubmit(ctx, actor, target.ProjectID)
		} else {
			err = assertAllowed(s.canProject(ctx, actor, target.ProjectID, "create", requestSubject))
		}
		if err != nil {
			return nil, err
		}
	}

	policy, err := matchPolicy(ctx, t, target.ProjectID, in.RequestData)
	if err != nil {
		return nil, err
	}
	if policy == nil {
		message := t.NoMatchMessage
		if message == "" {
			message = "No policies match the requested resource, you can access it without a request"
		}
		return nil, errutil.Forbidden("%s", message)
	}
	if t.ValidateConstraints != nil {
		if err := t.ValidateConstraints(policy, in.RequestData); err != nil {
			return nil, err
		}
	}
	if !in.SkipAutoApproval || t.AssertCanCreate != nil {
		if err := s.assertNoStoredAutoApproval(ctx, policy); err != nil {
			return nil, err
		}
	}
	if t.AssertCanCreate != nil {
		if err := t.AssertCanCreate(ctx, actor, policy, in); err != nil {
			return nil, err
		}
	}
	now := s.deps.Now()
	expires, err := policy.ResolveExpiry(in.RequestDuration, now)
	if err != nil {
		return nil, err
	}
	if t.AssertCanStayPending != nil {
		if err := t.AssertCanStayPending(ctx, actor, target.ProjectID, in); err != nil {
			return nil, err
		}
	}
	requester := models.Requester{Name: in.RequesterName, Email: in.RequesterEmail, MachineIdentityID: in.MachineIdentityID}
	if actor.Actor != auth.ActorTypeIdentity {
		id := actor.ActorID.String()
		requester.UserID = &id
	}
	if err := requester.Validate(); err != nil {
		return nil, err
	}
	request := models.OpenRequest(&models.OpenRequestInput{
		ProjectID: target.ProjectID, OrganizationID: actor.OrgID.String(),
		Policy:    models.RequestPolicy{ID: policy.ID(), Type: policy.Type(), ScopeType: policy.ScopeType(), ScopeID: policy.ScopeID(), Steps: policy.Steps()},
		Requester: requester, Payload: in.RequestData, Justification: in.Justification, ExpiresAt: expires,
	}, now)
	var created *models.Request
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		var err error
		created, err = st.Requests.Create(ctx, request)
		if err != nil || in.SkipApproverNotification {
			return err
		}
		return emitRequestEvent(ctx, tx, t, RequestRequested, created)
	})
	return created, err
}

func requestTarget(r *models.Request) ScopeTarget {
	return ScopeTarget{OrgID: r.OrganizationID(), ProjectID: r.ProjectID(), ScopeType: r.ScopeType(), ScopeID: r.ScopeID()}
}

func requestedBy(r *models.Request, actor *auth.Identity) bool {
	return r.IsRequestedBy(actor.ActorID.String(), actor.OrgID.String(), actor.Actor == auth.ActorTypeIdentity)
}

func (s *Service) canReadRequests(ctx context.Context, actor *auth.Identity, t *Type, target ScopeTarget) (bool, error) {
	if scope := t.scope(target.ScopeType); scope != nil && target.ScopeID != nil {
		if scope.CanReadRequests == nil {
			return false, errutil.NotImplemented("Approval request scope permissions are not available yet")
		}
		return scope.CanReadRequests(ctx, actor, target.ProjectID, *target.ScopeID)
	}
	if !t.ProjectWide {
		return false, nil
	}
	return s.canProject(ctx, actor, target.ProjectID, "read", requestSubject)
}

func (s *Service) reviewer(ctx context.Context, actor *auth.Identity, tx *pgtx.Tx) (models.ApproverIdentity, error) {
	var groups []string
	if s.deps.UserGroups != nil {
		var err error
		groups, err = s.deps.UserGroups.UserGroupIDs(ctx, actor, tx)
		if err != nil {
			return models.ApproverIdentity{}, err
		}
	}
	return models.NewApproverIdentity(actor.ActorID.String(), groups), nil
}

func hasStatus(err error, status int) bool {
	var apiErr *errutil.Error
	return errors.As(err, &apiErr) && apiErr.Status == status
}

func (s *Service) requestViews(ctx context.Context, actor *auth.Identity, t *Type, requests []*models.Request) ([]RequestView, error) {
	views := make([]RequestView, 0, len(requests))
	for _, request := range requests {
		views = append(views, RequestView{Request: request})
	}
	if t.SupportsBreakGlass {
		if err := s.decorateBreakGlass(ctx, actor, t, views); err != nil {
			return nil, err
		}
	}
	if t.FindBlockedRequestIDs == nil {
		return views, nil
	}

	ids := make([]string, 0, len(requests))
	for _, request := range requests {
		if request.IsPending() {
			ids = append(ids, request.ID())
		}
	}
	blocked := make(map[string]bool)
	if len(ids) != 0 {
		fresh, err := s.deps.Stores.Requests.ListByIDsPrimary(ctx, ids)
		if err != nil {
			return nil, err
		}
		pending := make([]*models.Request, 0, len(fresh))
		for _, request := range fresh {
			if request.AssertDecidable(s.deps.Now()) == nil {
				pending = append(pending, request)
			}
		}
		if len(pending) != 0 {
			blockedIDs, err := t.FindBlockedRequestIDs(ctx, pending)
			if err != nil {
				return nil, err
			}
			for _, id := range blockedIDs {
				blocked[id] = true
			}
		}
	}
	for i := range views {
		flag := blocked[views[i].Request.ID()]
		views[i].ApproversCanNoLongerApprove = &flag
	}
	return views, nil
}

func (s *Service) decorateBreakGlass(ctx context.Context, actor *auth.Identity, t *Type, views []RequestView) error {
	policyIDs := make([]string, 0)
	requestIDs := make([]string, 0)
	for _, view := range views {
		r := view.Request
		if r.Requester().UserID != nil {
			requestIDs = append(requestIDs, r.ID())
		}
		if policyID := r.PolicyID(); policyID != nil && r.IsPending() && actor.Actor == auth.ActorTypeUser &&
			r.Requester().Is(actor.ActorID.String(), false) {
			policyIDs = append(policyIDs, *policyID)
		}
	}
	policies, err := s.deps.Stores.Policies.ListByIDs(ctx, policyIDs)
	if err != nil {
		return err
	}
	policyByID := make(map[string]*models.Policy, len(policies))
	for _, policy := range policies {
		policyByID[policy.ID()] = policy
	}
	grants, err := s.deps.Stores.Grants.ListByRequestIDs(ctx, requestIDs)
	if err != nil {
		return err
	}
	grantByRequest := make(map[string][]*models.Grant)
	for _, grant := range grants {
		if id := grant.RequestID(); id != nil {
			grantByRequest[*id] = append(grantByRequest[*id], grant)
		}
	}
	var reviewer *models.ApproverIdentity
	for i := range views {
		view := &views[i]
		r := view.Request
		if userID := r.Requester().UserID; userID != nil {
			for _, grant := range grantByRequest[r.ID()] {
				if grant.IsHeldBy(*userID, false) {
					record := grant.Record()
					view.IsBreakGlass, view.BypassReason = record.IsBreakGlass, record.BypassReason
					break
				}
			}
		}
		if policyID := r.PolicyID(); policyID != nil && policyByID[*policyID] != nil && r.IsPending() &&
			actor.Actor == auth.ActorTypeUser && r.Requester().Is(actor.ActorID.String(), false) {
			if reviewer == nil {
				identity, err := s.reviewer(ctx, actor, nil)
				if err != nil {
					return err
				}
				reviewer = &identity
			}
			allowed, err := canBreakGlass(ctx, t, r, policyByID[*policyID], actor, *reviewer)
			if err != nil {
				return err
			}
			view.CanBreakGlass = allowed
		}
	}
	return nil
}

func (s *Service) DescribeRequest(ctx context.Context, actor *auth.Identity, request *models.Request) (RequestView, error) {
	t, err := s.types.get(request.Type())
	if err != nil {
		return RequestView{}, err
	}
	views := []RequestView{{Request: request}}
	if t.SupportsBreakGlass {
		if err := s.decorateBreakGlass(ctx, actor, t, views); err != nil {
			return RequestView{}, err
		}
	}
	return views[0], nil
}

func (s *Service) GetRequest(ctx context.Context, actor *auth.Identity, _, requestID string) (RequestView, error) {
	request, err := s.deps.Stores.Requests.FindByID(ctx, requestID)
	if err != nil {
		return RequestView{}, err
	}
	if request == nil {
		return RequestView{}, errutil.Forbidden("Request not found")
	}
	if err := s.assertOrgMember(ctx, actor, request.OrganizationID()); err != nil {
		return RequestView{}, err
	}
	t, err := s.types.get(request.Type())
	if err != nil {
		return RequestView{}, err
	}
	reviewer, err := s.reviewer(ctx, actor, nil)
	if err != nil {
		return RequestView{}, err
	}
	if !requestedBy(request, actor) {
		active := false
		if request.NamesApprover(reviewer) {
			active, err = isActiveReviewer(ctx, s.deps.Stores.Policies, nil, t, requestTarget(request), reviewer, request.AllApprovers())
			if err != nil {
				return RequestView{}, err
			}
		}
		if !active {
			if err := assertAllowed(s.canReadRequests(ctx, actor, t, requestTarget(request))); err != nil {
				return RequestView{}, err
			}
		}
	}
	canReview := false
	if request.AssertDecidable(s.deps.Now()) == nil {
		err = assertCanReviewStep(ctx, s.deps.Stores.Policies, nil, t, request, actor, reviewer)
		canReview = err == nil
		if err != nil && !hasStatus(err, http.StatusForbidden) && !hasStatus(err, http.StatusBadRequest) {
			return RequestView{}, err
		}
	}
	views, err := s.requestViews(ctx, actor, t, []*models.Request{request})
	if err != nil {
		return RequestView{}, err
	}
	view := views[0]
	view.CanReview = &canReview
	return view, nil
}

func (s *Service) ListRequests(ctx context.Context, actor *auth.Identity, policyType string, in ScopeInput) ([]RequestView, string, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, "", err
	}
	target, err := s.resolveScope(ctx, t, in.Scope, in.ScopeID, actor.OrgID.String())
	if err != nil {
		return nil, "", err
	}
	canRead, err := s.canReadRequests(ctx, actor, t, target)
	if err != nil {
		return nil, "", err
	}
	filter := store.ScopeFilter{Type: target.ScopeType, ID: target.ScopeID, Any: in.Scope == models.PolicyScopeProject}
	requests, err := s.deps.Stores.Requests.List(ctx, store.RequestFilter{Type: policyType, ProjectID: target.ProjectID, Scope: filter})
	if err != nil {
		return nil, "", err
	}
	visible := make([]*models.Request, 0, len(requests))
	readableScopes := make(map[string]bool)
	var reviewer *models.ApproverIdentity
	for _, request := range requests {
		readable := canRead
		requestScope, requestScopeID := request.ScopeType(), request.ScopeID()
		if filter.Any && t.RequiredScope != nil && requestScope != nil && *requestScope == string(*t.RequiredScope) {
			readable = false
			if requestScopeID != nil {
				var checked bool
				readable, checked = readableScopes[*requestScopeID]
				if !checked {
					readable, err = s.canReadRequests(ctx, actor, t, requestTarget(request))
					if err != nil && !hasStatus(err, http.StatusForbidden) {
						return nil, "", err
					}
					readableScopes[*requestScopeID] = readable
				}
			}
		}
		if !readable && !requestedBy(request, actor) {
			if reviewer == nil {
				identity, err := s.reviewer(ctx, actor, nil)
				if err != nil {
					return nil, "", err
				}
				reviewer = &identity
			}
			if !request.NamesApprover(*reviewer) {
				continue
			}
			active, err := isActiveReviewer(ctx, s.deps.Stores.Policies, nil, t, requestTarget(request), *reviewer, request.AllApprovers())
			if err != nil {
				return nil, "", err
			}
			if !active {
				continue
			}
		}
		visible = append(visible, request)
	}
	views, err := s.requestViews(ctx, actor, t, visible)
	return views, target.ProjectID, err
}

func (s *Service) CancelRequest(ctx context.Context, actor *auth.Identity, _, requestID string) (*models.Request, error) {
	request, err := s.deps.Stores.Requests.FindByID(ctx, requestID)
	if err != nil {
		return nil, err
	}
	if request == nil {
		return nil, errutil.Forbidden("Request not found")
	}
	if err := request.AssertPending(); err != nil {
		return nil, err
	}
	if !requestedBy(request, actor) {
		return nil, errutil.Forbidden("You are not the requester of this request")
	}
	t, err := s.types.get(request.Type())
	if err != nil {
		return nil, err
	}
	if t.CancelMessage != "" {
		return nil, errutil.BadRequest("%s", t.CancelMessage)
	}
	var canceled *models.Request
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		locked, err := st.Requests.FindByIDForUpdate(ctx, requestID)
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.BadRequest("Request is not pending")
		}
		if err := locked.Cancel(); err != nil {
			return err
		}
		canceled, err = st.Requests.Save(ctx, locked)
		if err != nil {
			return err
		}
		return emitRequestEvent(ctx, tx, t, RequestCancelled, canceled)
	})
	if err != nil {
		return nil, err
	}
	if t.OnRejected != nil {
		if err := t.OnRejected(ctx, canceled); err != nil {
			return nil, err
		}
	}
	return canceled, nil
}

func emitRequestEvent(ctx context.Context, tx *pgtx.Tx, t *Type, event RequestEvent, request *models.Request) error {
	if t.EmitRequestEvent == nil {
		return nil
	}
	return t.EmitRequestEvent(ctx, tx, event, request)
}
