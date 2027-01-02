package service

import (
	"context"
	"encoding/json"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ChangePolicy replaces the steps and constraints of a policy a product manages itself (a signer's policy). The
// product authorizes and validates the change.
func (s *Service) ChangePolicy(ctx context.Context, policyID string, steps []models.PolicyStep, constraints json.RawMessage) error {
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		locked, err := st.Policies.FindByIDForUpdate(ctx, policyID)
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.NotFound("Policy not found")
		}
		if err := locked.Edit(&models.PolicyEdit{Steps: &steps, Constraints: constraints}); err != nil {
			return err
		}
		_, err = st.Policies.Save(ctx, locked)
		return err
	})
}

// ProductRequestInput is a request a product opens on a policy it already chose and authorized.
type ProductRequestInput struct {
	ProjectID      string
	OrganizationID string
	Policy         models.RequestPolicy
	Requester      models.Requester
	Payload        json.RawMessage
	Justification  *string
}

func (in *ProductRequestInput) open() *models.OpenRequestInput {
	return &models.OpenRequestInput{
		ProjectID: in.ProjectID, OrganizationID: in.OrganizationID, Policy: in.Policy, Requester: in.Requester,
		Payload: in.Payload, Justification: in.Justification,
	}
}

// OpenRequestFromPolicy opens a pending request on the policy's steps and tells its approvers.
func (s *Service) OpenRequestFromPolicy(ctx context.Context, in *ProductRequestInput) (*models.Request, error) {
	t, err := s.types.get(in.Policy.Type)
	if err != nil {
		return nil, err
	}
	if err := in.Requester.Validate(); err != nil {
		return nil, err
	}
	request := models.OpenRequest(in.open(), s.deps.Now())
	var created *models.Request
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		var err error
		if created, err = st.Requests.Create(ctx, request); err != nil {
			return err
		}
		return emitRequestEvent(ctx, tx, t, RequestRequested, created)
	})
	return created, err
}

// PreApprove records an approved request with no steps and issues its grant. Nobody is notified: the grantee never
// asked for the access.
func (s *Service) PreApprove(ctx context.Context, in *ProductRequestInput, grant GrantSpec) (*models.Request, *models.Grant, error) {
	if err := in.Requester.Validate(); err != nil {
		return nil, nil, err
	}
	now := s.deps.Now()
	request := models.OpenPreApprovedRequest(in.open(), now)
	var created *models.Request
	var issued *models.Grant
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		var err error
		if created, err = st.Requests.Create(ctx, request); err != nil {
			return err
		}
		issued, err = st.Grants.Create(ctx, models.IssueGrant(created, grant.Attributes, grant.ExpiresAt, nil, now))
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	return created, issued, nil
}
