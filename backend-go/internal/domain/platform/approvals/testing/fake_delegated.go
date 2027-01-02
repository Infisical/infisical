package approvalstest

import (
	"context"
	"encoding/json"
	"time"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeDelegatedPolicies struct{ f *Fake }

func (s fakeDelegatedPolicies) FindByPolicyID(_ context.Context, policyID string) (*models.DelegatedPolicy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec, ok := s.f.delegatedPolicies[policyID]
	if !ok {
		return nil, nil
	}
	return models.RestoreDelegatedPolicy(&rec), nil
}

func (s fakeDelegatedPolicies) FindByPolicyIDPrimary(ctx context.Context, policyID string) (*models.DelegatedPolicy, error) {
	return s.FindByPolicyID(ctx, policyID)
}

func (s fakeDelegatedPolicies) Create(_ context.Context, policy *models.DelegatedPolicy) (*models.DelegatedPolicy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec := policy.Record()
	if _, taken := s.f.delegatedPolicies[rec.PolicyID]; taken {
		return nil, errutil.BadRequest("Approval policy with ID '%s' already has a delegated approver configured", rec.PolicyID)
	}
	now := s.f.Now()
	rec.CreatedAt, rec.UpdatedAt = now, now
	s.f.delegatedPolicies[rec.PolicyID] = rec
	return models.RestoreDelegatedPolicy(&rec), nil
}

func (s fakeDelegatedPolicies) Save(_ context.Context, policy *models.DelegatedPolicy) (*models.DelegatedPolicy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec := policy.Record()
	stored, ok := s.f.delegatedPolicies[rec.PolicyID]
	if !ok {
		return nil, nil
	}
	stored.Type, stored.ConnectionID, stored.UpdatedAt = rec.Type, rec.ConnectionID, s.f.Now()
	s.f.delegatedPolicies[rec.PolicyID] = stored
	return models.RestoreDelegatedPolicy(&stored), nil
}

func (s fakeDelegatedPolicies) DeleteByPolicyID(_ context.Context, policyID string) (*models.DelegatedPolicy, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec, ok := s.f.delegatedPolicies[policyID]
	if !ok {
		return nil, nil
	}
	delete(s.f.delegatedPolicies, policyID)
	return models.RestoreDelegatedPolicy(&rec), nil
}

type fakeDelegatedRequests struct{ f *Fake }

func (s fakeDelegatedRequests) find(match func(*models.DelegatedRequestRecord) bool) *models.DelegatedRequest {
	for id := range s.f.delegatedRequests {
		rec := s.f.delegatedRequests[id]
		if match(&rec) {
			return models.RestoreDelegatedRequest(&rec)
		}
	}
	return nil
}

func (s fakeDelegatedRequests) FindByID(_ context.Context, id string) (*models.DelegatedRequest, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.find(func(r *models.DelegatedRequestRecord) bool { return r.ID == id }), nil
}

func (s fakeDelegatedRequests) FindByIDPrimary(ctx context.Context, id string) (*models.DelegatedRequest, error) {
	return s.FindByID(ctx, id)
}

func (s fakeDelegatedRequests) FindByRequestID(_ context.Context, requestID string) (*models.DelegatedRequest, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.find(func(r *models.DelegatedRequestRecord) bool { return r.RequestID == requestID }), nil
}

func (s fakeDelegatedRequests) FindByRequestIDPrimary(ctx context.Context, requestID string) (*models.DelegatedRequest, error) {
	return s.FindByRequestID(ctx, requestID)
}

func (s fakeDelegatedRequests) ListByRequestIDs(_ context.Context, requestIDs []string) ([]*models.DelegatedRequest, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	var out []*models.DelegatedRequest
	for _, id := range requestIDs {
		if found := s.find(func(r *models.DelegatedRequestRecord) bool { return r.RequestID == id }); found != nil {
			out = append(out, found)
		}
	}
	return out, nil
}

func (s fakeDelegatedRequests) FindByProviderRequestID(_ context.Context, providerRequestID string) (*store.DelegatedRequestInScope, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	found := s.find(func(r *models.DelegatedRequestRecord) bool {
		return r.ProviderRequestID != nil && *r.ProviderRequestID == providerRequestID
	})
	if found == nil {
		return nil, nil
	}
	request, ok := s.f.requests[found.RequestID()]
	if !ok {
		return nil, nil
	}
	return &store.DelegatedRequestInScope{Request: found, OrganizationID: request.OrganizationID, ProjectID: request.ProjectID}, nil
}

func (s fakeDelegatedRequests) Create(_ context.Context, request *models.DelegatedRequest) (*models.DelegatedRequest, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec := request.Record()
	if _, ok := s.f.requests[rec.RequestID]; !ok {
		return nil, errutil.NotFound("Approval request with ID '%s' not found", rec.RequestID)
	}
	if s.find(func(r *models.DelegatedRequestRecord) bool { return r.RequestID == rec.RequestID }) != nil {
		return nil, errutil.BadRequest("Approval request with ID '%s' already has a delegated approval request", rec.RequestID)
	}
	now := s.f.Now()
	rec.CreatedAt, rec.UpdatedAt = now, now
	s.f.delegatedRequests[rec.ID] = rec
	return models.RestoreDelegatedRequest(&rec), nil
}

func (s fakeDelegatedRequests) update(id string, change func(*models.DelegatedRequestRecord) bool) (*models.DelegatedRequest, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec, ok := s.f.delegatedRequests[id]
	if !ok || !change(&rec) {
		return nil, nil
	}
	rec.UpdatedAt = s.f.Now()
	s.f.delegatedRequests[id] = rec
	return models.RestoreDelegatedRequest(&rec), nil
}

func (s fakeDelegatedRequests) Apply(_ context.Context, id string, t *models.DelegatedTransition) (*models.DelegatedRequest, error) {
	patch, err := t.DetailsPatchJSON()
	if err != nil {
		return nil, err
	}
	return s.update(id, func(rec *models.DelegatedRequestRecord) bool {
		if !t.Matches(rec) {
			return false
		}
		if t.Status != nil {
			rec.Status = *t.Status
		}
		if t.ProviderRequestID != nil {
			rec.ProviderRequestID = t.ProviderRequestID
		}
		if t.DispatchEventID != nil {
			rec.DispatchEventID = *t.DispatchEventID
		}
		if t.ClearDecisionRead {
			rec.DecisionReadRequestedAt = nil
		}
		if patch != nil {
			merged, err := mergeDetails(rec.Details, patch)
			if err != nil {
				return false
			}
			rec.Details = merged
		}
		return true
	})
}

// mergeDetails mirrors the jsonb || merge: keys in the patch replace stored ones, and a null stays a null.
func mergeDetails(stored models.DelegatedRequestDetails, patch []byte) (models.DelegatedRequestDetails, error) {
	var out models.DelegatedRequestDetails
	merged := map[string]json.RawMessage{}
	current, err := json.Marshal(stored)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(current, &merged); err != nil {
		return out, err
	}
	var changes map[string]json.RawMessage
	if err := json.Unmarshal(patch, &changes); err != nil {
		return out, err
	}
	for k, v := range changes {
		merged[k] = v
	}
	raw, err := json.Marshal(merged)
	if err != nil {
		return out, err
	}
	err = json.Unmarshal(raw, &out)
	return out, err
}

func (s fakeDelegatedRequests) IssueCallbackToken(_ context.Context, id string, encrypted []byte) (bool, error) {
	issued, err := s.update(id, func(rec *models.DelegatedRequestRecord) bool {
		if len(rec.EncryptedCallbackToken) > 0 {
			return false
		}
		rec.EncryptedCallbackToken = encrypted
		return true
	})
	return issued != nil, err
}

func (s fakeDelegatedRequests) ClaimDecisionRead(_ context.Context, id string, staleBefore, now time.Time) (*models.DelegatedRequest, error) {
	return s.update(id, func(rec *models.DelegatedRequestRecord) bool {
		if rec.Status != models.DelegatedStatusWaitingApproval {
			return false
		}
		if rec.DecisionReadRequestedAt != nil && !rec.DecisionReadRequestedAt.Before(staleBefore) {
			return false
		}
		rec.DecisionReadRequestedAt = &now
		return true
	})
}

func (s fakeDelegatedRequests) IncrementCallbackAttempts(_ context.Context, id string) (*models.DelegatedRequest, error) {
	return s.update(id, func(rec *models.DelegatedRequestRecord) bool {
		rec.CallbackAttempts++
		return true
	})
}
