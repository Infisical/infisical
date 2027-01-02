package service

import (
	"context"
	"encoding/json"
	"time"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OpenFromPolicyInput is a request its product already checked against the policy as it was at PolicyUpdatedAt.
type OpenFromPolicyInput struct {
	ProjectID       string
	OrganizationID  string
	PolicyID        string
	PolicyName      string
	PolicyUpdatedAt time.Time
	Requester       models.Requester
	Payload         json.RawMessage
	Justification   *string
	ExpiresAt       *time.Time
}

// OpenRequestFromPolicy creates a request under a share lock on its policy, so a policy edit committed after the
// product's checks refuses the request instead of opening it against a scope that no longer holds. A policy
// without steps hands the request to its delegated reviewer.
func (s *Service) OpenRequestFromPolicy(ctx context.Context, policyType string, in OpenFromPolicyInput) (*models.Request, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, err
	}
	if err := in.Requester.Validate(); err != nil {
		return nil, err
	}
	var created *models.Request
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		policy, err := st.Policies.FindByIDForShare(ctx, in.PolicyID)
		if err != nil {
			return err
		}
		if policy == nil {
			return errutil.NotFound("Policy '%s' was deleted before the request could be created", in.PolicyName)
		}
		if !policy.UpdatedAt().Equal(in.PolicyUpdatedAt) {
			return errutil.BadRequest("Policy '%s' was changed while the request was being created. Submit the request again.", in.PolicyName)
		}
		steps := policy.Steps()
		var delegatedPolicy *models.DelegatedPolicy
		if len(steps) == 0 {
			if delegatedPolicy, err = st.DelegatedPolicies.FindByPolicyIDPrimary(ctx, in.PolicyID); err != nil {
				return err
			}
			if delegatedPolicy == nil {
				return errutil.BadRequest("Policy '%s' has no approvers configured", in.PolicyName)
			}
		}
		request := models.OpenRequest(&models.OpenRequestInput{
			ProjectID: in.ProjectID, OrganizationID: in.OrganizationID,
			Policy:    models.RequestPolicy{ID: policy.ID(), Type: policy.Type(), ScopeType: policy.ScopeType(), ScopeID: policy.ScopeID(), Steps: steps},
			Requester: in.Requester, Payload: in.Payload, Justification: in.Justification, ExpiresAt: in.ExpiresAt,
		}, s.deps.Now())
		if created, err = st.Requests.Create(ctx, request); err != nil {
			return err
		}
		if delegatedPolicy != nil {
			if _, err := s.CreateDelegatedRequest(ctx, tx, created, delegatedPolicy); err != nil {
				return err
			}
		}
		return emitRequestEvent(ctx, tx, t, RequestRequested, created)
	})
	return created, err
}
