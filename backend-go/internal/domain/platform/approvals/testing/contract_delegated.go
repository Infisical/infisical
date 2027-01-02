package approvalstest

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
)

func runDelegatedContract(t *testing.T, s *store.Stores, newFixture func(t *testing.T) Fixture) {
	t.Helper()
	ctx := t.Context()

	newPendingRequest := func(t *testing.T, fx *Fixture) *models.Request {
		t.Helper()
		policy, err := s.Policies.Create(ctx, contractPolicy(t, fx, "secret-access"))
		require.NoError(t, err)
		request, err := s.Requests.Create(ctx, contractRequest(fx, policy, nil))
		require.NoError(t, err)
		return request
	}

	t.Run("delegated policy is created once, retargeted and deleted", func(t *testing.T) {
		fx := newFixture(t)
		policy, err := s.Policies.Create(ctx, contractPolicy(t, &fx, "secret-access"))
		require.NoError(t, err)

		created, err := s.DelegatedPolicies.Create(ctx, models.NewDelegatedPolicy(policy.ID(), models.DelegatedPolicyTypeServiceNow, fx.ConnectionID, time.Now()))
		require.NoError(t, err)
		require.Equal(t, fx.ConnectionID, created.ConnectionID())

		_, err = s.DelegatedPolicies.Create(ctx, models.NewDelegatedPolicy(policy.ID(), models.DelegatedPolicyTypeServiceNow, fx.ConnectionID, time.Now()))
		require.EqualError(t, err, "Approval policy with ID '"+policy.ID()+"' already has a delegated approver configured")

		found, err := s.DelegatedPolicies.FindByPolicyID(ctx, policy.ID())
		require.NoError(t, err)
		require.False(t, found.Retarget(nil, nil))
		saved, err := s.DelegatedPolicies.Save(ctx, found)
		require.NoError(t, err)
		require.Equal(t, models.DelegatedPolicyTypeServiceNow, saved.Type())

		deleted, err := s.DelegatedPolicies.DeleteByPolicyID(ctx, policy.ID())
		require.NoError(t, err)
		require.Equal(t, created.Record().ID, deleted.Record().ID)
		gone, err := s.DelegatedPolicies.FindByPolicyIDPrimary(ctx, policy.ID())
		require.NoError(t, err)
		require.Nil(t, gone)
		again, err := s.DelegatedPolicies.DeleteByPolicyID(ctx, policy.ID())
		require.NoError(t, err)
		require.Nil(t, again)
	})

	t.Run("delegated request moves only through transitions that match its state", func(t *testing.T) {
		fx := newFixture(t)
		request := newPendingRequest(t, &fx)
		delegated, err := s.DelegatedRequests.Create(ctx, models.NewDelegatedRequest(request.ID(), models.DelegatedPolicyTypeServiceNow, time.Now()))
		require.NoError(t, err)
		require.Equal(t, models.DelegatedStatusPendingDispatch, delegated.Status())

		_, err = s.DelegatedRequests.Create(ctx, models.NewDelegatedRequest(request.ID(), models.DelegatedPolicyTypeServiceNow, time.Now()))
		require.EqualError(t, err, "Approval request with ID '"+request.ID()+"' already has a delegated approval request")

		stale, err := s.DelegatedRequests.Apply(ctx, delegated.ID(), models.TransitionFailDispatch("00000000-0000-4000-8000-000000000000", "down"))
		require.NoError(t, err)
		require.Nil(t, stale)

		failed, err := s.DelegatedRequests.Apply(ctx, delegated.ID(), models.TransitionFailDispatch(delegated.DispatchEventID(), "down"))
		require.NoError(t, err)
		require.Equal(t, models.DelegatedStatusFailedDispatch, failed.Status())
		require.Equal(t, "down", *failed.Details().StatusReason)

		reopened, err := s.DelegatedRequests.Apply(ctx, delegated.ID(), models.TransitionReopenDispatch(delegated.DispatchEventID()))
		require.NoError(t, err)
		require.Nil(t, reopened.Details().StatusReason)

		recordNumber := "RITM0010001"
		delivered, err := s.DelegatedRequests.Apply(ctx, delegated.ID(), models.TransitionDeliver("sys-1", &models.DelegatedProviderDetails{
			Type: models.DelegatedPolicyTypeServiceNow, RecordNumber: recordNumber,
		}))
		require.NoError(t, err)
		require.True(t, delivered.IsWaitingApproval())
		require.Equal(t, recordNumber, delivered.Details().Provider.RecordNumber)

		scoped, err := s.DelegatedRequests.FindByProviderRequestID(ctx, "sys-1")
		require.NoError(t, err)
		require.Equal(t, delegated.ID(), scoped.Request.ID())
		require.Equal(t, fx.OrgID, scoped.OrganizationID)
		require.Equal(t, fx.ProjectID, scoped.ProjectID)
		unknown, err := s.DelegatedRequests.FindByProviderRequestID(ctx, "sys-unknown")
		require.NoError(t, err)
		require.Nil(t, unknown)

		listed, err := s.DelegatedRequests.ListByRequestIDs(ctx, []string{request.ID()})
		require.NoError(t, err)
		require.Len(t, listed, 1)
	})

	t.Run("callback token is issued once and decision reads are claimed once", func(t *testing.T) {
		fx := newFixture(t)
		request := newPendingRequest(t, &fx)
		delegated, err := s.DelegatedRequests.Create(ctx, models.NewDelegatedRequest(request.ID(), models.DelegatedPolicyTypeServiceNow, time.Now()))
		require.NoError(t, err)

		issued, err := s.DelegatedRequests.IssueCallbackToken(ctx, delegated.ID(), []byte("first"))
		require.NoError(t, err)
		require.True(t, issued)
		issued, err = s.DelegatedRequests.IssueCallbackToken(ctx, delegated.ID(), []byte("second"))
		require.NoError(t, err)
		require.False(t, issued)
		found, err := s.DelegatedRequests.FindByIDPrimary(ctx, delegated.ID())
		require.NoError(t, err)
		require.Equal(t, []byte("first"), found.EncryptedCallbackToken())

		now := time.Now()
		notWaiting, err := s.DelegatedRequests.ClaimDecisionRead(ctx, delegated.ID(), now.Add(-time.Hour), now)
		require.NoError(t, err)
		require.Nil(t, notWaiting)

		_, err = s.DelegatedRequests.Apply(ctx, delegated.ID(), models.TransitionDeliver("sys-2", nil))
		require.NoError(t, err)
		claimed, err := s.DelegatedRequests.ClaimDecisionRead(ctx, delegated.ID(), now.Add(-time.Hour), now)
		require.NoError(t, err)
		require.NotNil(t, claimed)
		again, err := s.DelegatedRequests.ClaimDecisionRead(ctx, delegated.ID(), now.Add(-time.Hour), now)
		require.NoError(t, err)
		require.Nil(t, again)

		counted, err := s.DelegatedRequests.IncrementCallbackAttempts(ctx, delegated.ID())
		require.NoError(t, err)
		require.Equal(t, 1, counted.CallbackAttempts())

		canceled, err := s.DelegatedRequests.Apply(ctx, delegated.ID(), models.TransitionCancel(models.DelegatedStatusWaitingApproval, "canceled"))
		require.NoError(t, err)
		require.True(t, canceled.IsFinal())
		require.Nil(t, canceled.Record().DecisionReadRequestedAt)
	})

	t.Run("missing delegated rows are nil, not errors", func(t *testing.T) {
		missing := "00000000-0000-4000-8000-000000000000"
		request, err := s.DelegatedRequests.FindByID(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, request)
		request, err = s.DelegatedRequests.FindByRequestID(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, request)
		applied, err := s.DelegatedRequests.Apply(ctx, missing, models.TransitionFail("gone"))
		require.NoError(t, err)
		require.Nil(t, applied)
		policy, err := s.DelegatedPolicies.FindByPolicyID(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, policy)
	})
}
