// Package approvalstest holds the in-memory approval stores and the contract every implementation must pass.
package approvalstest

import (
	"context"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/errutil"
)

// Fake is the in-memory state behind the approval stores. They share it because grants are looked up
// through their request's policy.
type Fake struct {
	mu       sync.Mutex
	policies map[string]models.PolicyRecord
	requests map[string]models.RequestRecord
	grants   map[string]models.GrantRecord
	// delegatedPolicies is keyed by approval policy id, delegatedRequests by delegated request id.
	delegatedPolicies map[string]models.DelegatedPolicyRecord
	delegatedRequests map[string]models.DelegatedRequestRecord
	autoApproval      map[string]*models.AutoApprovalConfig
	// Now stamps createdAt/updatedAt the way the database would.
	Now func() time.Time
}

func NewFake() *Fake {
	return &Fake{
		policies: map[string]models.PolicyRecord{},
		requests: map[string]models.RequestRecord{},
		grants:   map[string]models.GrantRecord{},

		delegatedPolicies: map[string]models.DelegatedPolicyRecord{},
		delegatedRequests: map[string]models.DelegatedRequestRecord{},
		autoApproval:      map[string]*models.AutoApprovalConfig{},
		Now:               time.Now,
	}
}

// Stores returns the approval stores over this state.
func (f *Fake) Stores() store.Stores {
	return store.Stores{
		Policies: fakePolicies{f}, Requests: fakeRequests{f}, Grants: fakeGrants{f},
		DelegatedPolicies: fakeDelegatedPolicies{f}, DelegatedRequests: fakeDelegatedRequests{f},
		AutoApproval: fakeAutoApproval{f},
	}
}

// Snapshot captures the state and returns a function that restores it, for pgtx.NewInMemoryRunner.
func (f *Fake) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	policies, requests, grants := copyMap(f.policies), copyMap(f.requests), copyMap(f.grants)
	delegatedPolicies, delegatedRequests := copyMap(f.delegatedPolicies), copyMap(f.delegatedRequests)
	autoApproval := copyMap(f.autoApproval)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.policies, f.requests, f.grants = policies, requests, grants
		f.delegatedPolicies, f.delegatedRequests = delegatedPolicies, delegatedRequests
		f.autoApproval = autoApproval
	}
}

func copyMap[V any](in map[string]V) map[string]V {
	out := make(map[string]V, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func matchesScope(scope store.ScopeFilter, scopeType, scopeID *string) bool {
	switch {
	case scope.Any:
		return true
	case scope.Type == nil:
		return scopeType == nil
	case scopeType == nil || *scopeType != *scope.Type:
		return false
	case scope.ID == nil:
		return true
	default:
		return scopeID != nil && *scopeID == *scope.ID
	}
}

func samePtr(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

type fakePolicies struct{ f *Fake }

func (s fakePolicies) find(id string) *models.Policy {
	rec, ok := s.f.policies[id]
	if !ok {
		return nil
	}
	return models.RestorePolicy(&rec)
}

func (s fakePolicies) FindByID(_ context.Context, id string) (*models.Policy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.find(id), nil
}

func (s fakePolicies) FindByIDForUpdate(ctx context.Context, id string) (*models.Policy, error) {
	return s.FindByID(ctx, id)
}

func (s fakePolicies) FindByIDForShare(ctx context.Context, id string) (*models.Policy, error) {
	return s.FindByID(ctx, id)
}

func (s fakePolicies) ListByScope(_ context.Context, filter store.PolicyFilter) ([]*models.Policy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	out := []*models.Policy{}
	for _, rec := range s.f.policies { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if rec.Type == filter.Type && rec.ProjectID == filter.ProjectID && matchesScope(filter.Scope, rec.ScopeType, rec.ScopeID) {
			out = append(out, models.RestorePolicy(&rec))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID() < out[j].ID() })
	return out, nil
}

func (s fakePolicies) FindOneInScope(_ context.Context, policyType string, scopeType, scopeID *string) (*models.Policy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	for _, rec := range s.f.policies { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if rec.Type == policyType && samePtr(rec.ScopeType, scopeType) && samePtr(rec.ScopeID, scopeID) {
			return models.RestorePolicy(&rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.PolicyStore
}

func (s fakePolicies) ListByIDs(_ context.Context, ids []string) ([]*models.Policy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	out := []*models.Policy{}
	for _, id := range ids {
		if policy := s.find(id); policy != nil {
			out = append(out, policy)
		}
	}
	return out, nil
}

func (s fakePolicies) ListInScopes(_ context.Context, policyType, scopeType string, scopeIDs []string) ([]*models.Policy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	out := []*models.Policy{}
	for _, rec := range s.f.policies { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if rec.Type == policyType && inScopes(&rec, scopeType, scopeIDs) {
			out = append(out, models.RestorePolicy(&rec))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID() < out[j].ID() })
	return out, nil
}

func (s fakePolicies) ListRequestableScopes(_ context.Context, policyType, scopeType string, scopeIDs []string) ([]store.RequestableScope, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	hasApprovers := map[string]bool{}
	for _, rec := range s.f.policies { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if rec.Type != policyType || !inScopes(&rec, scopeType, scopeIDs) {
			continue
		}
		approvers := len(allStepApprovers(rec.Steps)) > 0
		if !approvers && !s.f.autoApproval[rec.ID].HasRules() {
			continue
		}
		hasApprovers[*rec.ScopeID] = hasApprovers[*rec.ScopeID] || approvers
	}
	out := make([]store.RequestableScope, 0, len(hasApprovers))
	for scopeID, approvers := range hasApprovers {
		out = append(out, store.RequestableScope{ScopeID: scopeID, HasApprovers: approvers})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ScopeID < out[j].ScopeID })
	return out, nil
}

func (s fakePolicies) DeleteInScope(_ context.Context, policyType *string, scopeType, scopeID string) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	for id, rec := range s.f.policies { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if inScope(rec.ScopeType, rec.ScopeID, scopeType, scopeID) && (policyType == nil || rec.Type == *policyType) {
			s.f.deletePolicy(id)
		}
	}
	return nil
}

func (s fakePolicies) RemoveStepApprover(_ context.Context, filter store.ApproverSubjectFilter) error {
	s.f.editPolicies(func(rec *models.PolicyRecord) bool { return subjectPolicy(rec, filter) }, subjectMatcher(filter), nil)
	return nil
}

func (s fakePolicies) RemoveBypasser(_ context.Context, filter store.ApproverSubjectFilter) error {
	s.f.editPolicies(func(rec *models.PolicyRecord) bool { return subjectPolicy(rec, filter) }, nil, subjectMatcher(filter))
	return nil
}

func (s fakePolicies) RemoveUserStepApprovers(_ context.Context, users store.UsersInScopeTypes, projectIDs []string) error {
	s.f.editPolicies(func(rec *models.PolicyRecord) bool {
		return slices.Contains(projectIDs, rec.ProjectID) && rec.ScopeType != nil && slices.Contains(users.ScopeTypes, *rec.ScopeType)
	}, usersMatcher(users.UserIDs), nil)
	return nil
}

func (s fakePolicies) RemoveUsersInOrgs(_ context.Context, users store.UsersInScopeTypes, orgIDs []string) error {
	s.f.editPolicies(func(rec *models.PolicyRecord) bool {
		return slices.Contains(orgIDs, rec.OrganizationID) && rec.ScopeType != nil && slices.Contains(users.ScopeTypes, *rec.ScopeType)
	}, usersMatcher(users.UserIDs), usersMatcher(users.UserIDs))
	return nil
}

func subjectPolicy(rec *models.PolicyRecord, filter store.ApproverSubjectFilter) bool {
	if rec.ProjectID != filter.ProjectID {
		return false
	}
	if filter.ScopeType == nil {
		return true
	}
	return rec.ScopeType != nil && *rec.ScopeType == *filter.ScopeType &&
		(filter.ScopeID == nil || (rec.ScopeID != nil && *rec.ScopeID == *filter.ScopeID))
}

func subjectMatcher(filter store.ApproverSubjectFilter) func(models.Approver) bool {
	return func(a models.Approver) bool {
		if filter.UserID != nil {
			return a.Type == models.ApproverTypeUser && a.ID == *filter.UserID
		}
		return filter.GroupID != nil && a.Type == models.ApproverTypeGroup && a.ID == *filter.GroupID
	}
}

func usersMatcher(userIDs []string) func(models.Approver) bool {
	return func(a models.Approver) bool {
		return a.Type == models.ApproverTypeUser && slices.Contains(userIDs, a.ID)
	}
}

// editPolicies drops the matching step approvers and bypassers of the selected policies.
func (f *Fake) editPolicies(selected func(*models.PolicyRecord) bool, approver, bypasser func(models.Approver) bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, rec := range f.policies { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if !selected(&rec) {
			continue
		}
		if approver != nil {
			steps := make([]models.PolicyStep, len(rec.Steps))
			for i, step := range rec.Steps {
				step.Approvers = slices.DeleteFunc(slices.Clone(step.Approvers), approver)
				steps[i] = step
			}
			rec.Steps = steps
		}
		if bypasser != nil {
			rec.Bypassers = slices.DeleteFunc(slices.Clone(rec.Bypassers), bypasser)
		}
		f.policies[id] = rec
	}
}

func inScopes(rec *models.PolicyRecord, scopeType string, scopeIDs []string) bool {
	return rec.ScopeType != nil && *rec.ScopeType == scopeType && rec.ScopeID != nil && slices.Contains(scopeIDs, *rec.ScopeID)
}

func allStepApprovers(steps []models.PolicyStep) []models.Approver {
	var out []models.Approver
	for _, step := range steps {
		out = append(out, step.Approvers...)
	}
	return out
}

func (s fakePolicies) Create(_ context.Context, policy *models.Policy) (*models.Policy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec := policy.Record()
	if rec.Type == string(models.PolicyTypePamAccess) && rec.ScopeID != nil {
		for _, other := range s.f.policies { //nolint:gocritic // Map entries are stored and snapshotted by value.
			if other.Type == rec.Type && samePtr(other.ScopeType, rec.ScopeType) && samePtr(other.ScopeID, rec.ScopeID) {
				return nil, errutil.BadRequest("An approval policy already governs this scope. Update it instead of creating another.")
			}
		}
	}
	rec.CreatedAt, rec.UpdatedAt = s.f.Now(), s.f.Now()
	s.f.policies[rec.ID] = rec
	return models.RestorePolicy(&rec), nil
}

func (s fakePolicies) Save(_ context.Context, policy *models.Policy) (*models.Policy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	stored, ok := s.f.policies[policy.ID()]
	if !ok {
		return nil, nil //nolint:nilnil // matches Postgres, which reloads a row that is gone
	}
	rec, changes := policy.Record(), policy.PendingChanges()
	if changes.Row {
		stored.Name, stored.MaxRequestTTL = rec.Name, rec.MaxRequestTTL
		stored.Conditions, stored.Constraints = rec.Conditions, rec.Constraints
		stored.BypassForMachineIdentities, stored.EnforcementLevel = rec.BypassForMachineIdentities, rec.EnforcementLevel
		stored.UpdatedAt = s.f.Now()
	}
	if changes.Steps {
		stored.Steps = rec.Steps
	}
	if changes.Bypassers {
		stored.Bypassers = rec.Bypassers
	}
	s.f.policies[stored.ID] = stored
	return models.RestorePolicy(&stored), nil
}

func (s fakePolicies) DeleteByID(_ context.Context, id string) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	s.f.deletePolicy(id)
	return nil
}

func (f *Fake) deletePolicy(id string) {
	delete(f.policies, id)
	delete(f.autoApproval, id)
	// The request's policyId foreign key is ON DELETE SET NULL.
	for requestID, rec := range f.requests { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if rec.PolicyID != nil && *rec.PolicyID == id {
			rec.PolicyID = nil
			f.requests[requestID] = rec
		}
	}
}

type fakeRequests struct{ f *Fake }

func (s fakeRequests) filter(keep func(models.RequestRecord) bool) []*models.Request {
	out := []*models.Request{}
	for _, rec := range s.f.requests { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if keep(rec) {
			out = append(out, models.RestoreRequest(&rec))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID() < out[j].ID() })
	return out
}

func (s fakeRequests) FindByID(_ context.Context, id string) (*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec, ok := s.f.requests[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.RequestStore
	}
	return models.RestoreRequest(&rec), nil
}

func (s fakeRequests) FindByIDForUpdate(ctx context.Context, id string) (*models.Request, error) {
	return s.FindByID(ctx, id)
}

func (s fakeRequests) FindByIDPrimary(ctx context.Context, id string) (*models.Request, error) {
	return s.FindByID(ctx, id)
}

func (s fakeRequests) ListByIDsPrimary(ctx context.Context, ids []string) ([]*models.Request, error) {
	return s.ListByIDs(ctx, ids)
}

func (s fakeRequests) ListByIDs(_ context.Context, ids []string) ([]*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	wanted := map[string]bool{}
	for _, id := range ids {
		wanted[id] = true
	}
	return s.filter(func(rec models.RequestRecord) bool { return wanted[rec.ID] }), nil
}

func (s fakeRequests) List(_ context.Context, filter store.RequestFilter) ([]*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	out := s.filter(func(rec models.RequestRecord) bool {
		return rec.Type == filter.Type && rec.ProjectID == filter.ProjectID &&
			(filter.Status == nil || rec.Status == *filter.Status) && matchesScope(filter.Scope, rec.ScopeType, rec.ScopeID)
	})
	sort.SliceStable(out, func(i, j int) bool { return out[i].Record().CreatedAt.After(out[j].Record().CreatedAt) })
	return out, nil
}

func (s fakeRequests) ListPendingByRequester(_ context.Context, requestType, projectID string, requester store.RequesterFilter) ([]*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.filter(func(rec models.RequestRecord) bool {
		return rec.Type == requestType && rec.ProjectID == projectID && rec.Status == models.RequestStatusPending &&
			rec.Requester.Is(requester.ID, requester.IsMachineIdentity)
	}), nil
}

func (s fakeRequests) ListPendingByPolicyForUpdate(_ context.Context, policyID string) ([]*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.filter(func(rec models.RequestRecord) bool {
		return rec.PolicyID != nil && *rec.PolicyID == policyID && rec.Status == models.RequestStatusPending
	}), nil
}

func (s fakeRequests) Create(_ context.Context, request *models.Request) (*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec := request.Record()
	rec.CreatedAt, rec.UpdatedAt = s.f.Now(), s.f.Now()
	s.f.requests[rec.ID] = rec
	return models.RestoreRequest(&rec), nil
}

func (s fakeRequests) Save(_ context.Context, request *models.Request) (*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	stored, ok := s.f.requests[request.ID()]
	persisted := request.PersistedStatus()
	if !ok || persisted == nil || stored.Status != *persisted {
		return nil, errutil.Conflict("Request is not pending")
	}
	rec := request.Record()
	rec.CreatedAt, rec.UpdatedAt = stored.CreatedAt, s.f.Now()
	if !request.HasAutoApprovalChanged() {
		rec.AutoApprovedAt, rec.AutoApprovalEvidence = stored.AutoApprovedAt, stored.AutoApprovalEvidence
	}
	s.f.requests[rec.ID] = rec
	return models.RestoreRequest(&rec), nil
}

func (s fakeRequests) close(keep func(models.RequestRecord) bool, status models.RequestStatus, limit int) []*models.Request {
	out := []*models.Request{}
	for _, request := range s.filter(keep) {
		if limit > 0 && len(out) == limit {
			break
		}
		rec := request.Record()
		rec.Status, rec.UpdatedAt = status, s.f.Now()
		s.f.requests[rec.ID] = rec
		out = append(out, models.RestoreRequest(&rec))
	}
	return out
}

func (s fakeRequests) ClosePendingByPolicy(_ context.Context, policyID string, closure models.RequestClosure) ([]*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.close(func(rec models.RequestRecord) bool {
		return rec.PolicyID != nil && *rec.PolicyID == policyID && rec.Status == models.RequestStatusPending
	}, models.RequestStatus(closure), 0), nil
}

func (s fakeRequests) ClosePendingInScope(_ context.Context, policyType, scopeType, scopeID string, closure models.RequestClosure) ([]*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.close(func(rec models.RequestRecord) bool {
		return rec.Status == models.RequestStatusPending && rec.Type == policyType && inScope(rec.ScopeType, rec.ScopeID, scopeType, scopeID)
	}, models.RequestStatus(closure), 0), nil
}

func (s fakeRequests) ClosePendingByIDs(_ context.Context, ids []string, closure models.RequestClosure) ([]*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.close(func(rec models.RequestRecord) bool {
		return rec.Status == models.RequestStatusPending && slices.Contains(ids, rec.ID)
	}, models.RequestStatus(closure), 0), nil
}

func (s fakeRequests) DeleteInScope(_ context.Context, policyType *string, scopeType, scopeID string) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	for id, rec := range s.f.requests { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if inScope(rec.ScopeType, rec.ScopeID, scopeType, scopeID) && (policyType == nil || rec.Type == *policyType) {
			delete(s.f.requests, id)
		}
	}
	return nil
}

func inScope(recScopeType, recScopeID *string, scopeType, scopeID string) bool {
	return recScopeType != nil && *recScopeType == scopeType && recScopeID != nil && *recScopeID == scopeID
}

func (s fakeRequests) CloseOpenByPolicy(_ context.Context, policyID string) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	s.close(func(rec models.RequestRecord) bool {
		return rec.PolicyID != nil && *rec.PolicyID == policyID && rec.Status == models.RequestStatusOpen
	}, models.RequestStatusClosed, 0)
	return nil
}

func (s fakeRequests) CloseOverdue(_ context.Context, now time.Time, limit int) ([]*models.Request, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.close(func(rec models.RequestRecord) bool {
		return rec.Status == models.RequestStatusPending && rec.ExpiresAt != nil && rec.ExpiresAt.Before(now)
	}, models.RequestStatusExpired, limit), nil
}

type fakeGrants struct{ f *Fake }

func (s fakeGrants) filter(keep func(models.GrantRecord) bool) []*models.Grant {
	out := []*models.Grant{}
	for _, rec := range s.f.grants { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if keep(rec) {
			out = append(out, models.RestoreGrant(&rec))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID() < out[j].ID() })
	return out
}

func (s fakeGrants) FindByID(_ context.Context, id string) (*models.Grant, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec, ok := s.f.grants[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.GrantStore
	}
	return models.RestoreGrant(&rec), nil
}

func (s fakeGrants) FindByIDForUpdate(ctx context.Context, id string) (*models.Grant, error) {
	return s.FindByID(ctx, id)
}

func (s fakeGrants) FindByIDPrimary(ctx context.Context, id string) (*models.Grant, error) {
	return s.FindByID(ctx, id)
}

func (s fakeGrants) List(_ context.Context, filter store.GrantFilter) ([]*models.Grant, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.filter(func(rec models.GrantRecord) bool {
		if rec.Type != filter.Type || rec.ProjectID != filter.ProjectID || (filter.Status != nil && rec.Status != *filter.Status) {
			return false
		}
		if filter.Scope != nil && !filter.Scope.Any {
			var request models.RequestRecord
			if rec.RequestID != nil {
				request = s.f.requests[*rec.RequestID]
			}
			if filter.Scope.Type == nil && request.ScopeType != nil {
				return false
			}
			if filter.Scope.Type != nil && (request.ScopeType == nil || *request.ScopeType != *filter.Scope.Type ||
				request.ScopeID == nil || filter.Scope.ID == nil || *request.ScopeID != *filter.Scope.ID) {
				return false
			}
		}
		return filter.Grantee == nil || models.RestoreGrant(&rec).IsHeldBy(filter.Grantee.ID, filter.Grantee.IsMachineIdentity)
	}), nil
}

func (s fakeGrants) ListByRequestIDs(_ context.Context, requestIDs []string) ([]*models.Grant, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	wanted := map[string]bool{}
	for _, id := range requestIDs {
		wanted[id] = true
	}
	return s.filter(func(rec models.GrantRecord) bool { return rec.RequestID != nil && wanted[*rec.RequestID] }), nil
}

func (s fakeGrants) ListActiveByPolicy(_ context.Context, policyID string) ([]*models.Grant, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.filter(func(rec models.GrantRecord) bool {
		if rec.Status != models.GrantStatusActive || rec.RequestID == nil {
			return false
		}
		request, ok := s.f.requests[*rec.RequestID]
		return ok && request.PolicyID != nil && *request.PolicyID == policyID
	}), nil
}

func (s fakeGrants) Create(_ context.Context, grant *models.Grant) (*models.Grant, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec := grant.Record()
	now := s.f.Now()
	rec.CreatedAt = &now
	s.f.grants[rec.ID] = rec
	return models.RestoreGrant(&rec), nil
}

func (s fakeGrants) Save(_ context.Context, grant *models.Grant) (*models.Grant, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	stored, ok := s.f.grants[grant.ID()]
	persisted := grant.PersistedStatus()
	if !ok || persisted == nil || stored.Status != *persisted {
		return nil, errutil.Conflict("Grant is not active")
	}
	rec := grant.Record()
	s.f.grants[rec.ID] = rec
	return models.RestoreGrant(&rec), nil
}

func (s fakeGrants) ExpireOverdue(_ context.Context, now time.Time) (int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	count := 0
	for id, rec := range s.f.grants { //nolint:gocritic // Map entries are stored and snapshotted by value.
		if rec.Status == models.GrantStatusActive && rec.ExpiresAt != nil && rec.ExpiresAt.Before(now) {
			rec.Status = models.GrantStatusExpired
			s.f.grants[id] = rec
			count++
		}
	}
	return count, nil
}

func (s fakeGrants) RevokeActiveByIDs(_ context.Context, ids []string, now time.Time) (int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	count := 0
	for _, id := range ids {
		if rec, ok := s.f.grants[id]; ok && rec.Status == models.GrantStatusActive {
			rec.Status, rec.RevokedAt = models.GrantStatusRevoked, &now
			s.f.grants[id] = rec
			count++
		}
	}
	return count, nil
}
