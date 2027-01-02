package approvalstest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
)

func runAutoApprovalContract(t *testing.T, s *store.Stores, newFixture func(t *testing.T) Fixture) {
	ctx := t.Context()

	t.Run("auto-approval config round-trips and is replaced whole", func(t *testing.T) {
		fx := newFixture(t)
		policy, err := s.Policies.Create(ctx, contractPolicy(t, &fx, "pam-access"))
		require.NoError(t, err)
		connectionID := fx.ConnectionID
		user := "user:" + fx.UserIDs[0]
		config := &models.AutoApprovalConfig{
			Inputs: []models.AutoApprovalInput{{ConnectionID: connectionID, Subject: "issue"}},
			Rules: []models.AutoApprovalRule{
				{ID: uuid.NewString(), Name: "Ticket and requester", Conditions: []models.AutoApprovalCondition{
					{ID: uuid.NewString(), ConnectionID: &connectionID, Subject: "issue", Constraint: "status-is", Values: []string{"Done"}, ContextConnectionIDs: []string{}},
					{ID: uuid.NewString(), Subject: models.AutoApprovalSubjectRequester, Constraint: "is-one-of", Values: []string{user}, ContextConnectionIDs: []string{}},
				}},
				{ID: uuid.NewString(), Name: "Device", Conditions: []models.AutoApprovalCondition{
					{ID: uuid.NewString(), Subject: models.AutoApprovalSubjectDevicePosture, Constraint: "passes", Values: []string{}, ContextConnectionIDs: []string{}},
				}},
			},
		}
		require.NoError(t, s.AutoApproval.Replace(ctx, policy.ID(), config))

		found, err := s.AutoApproval.FindByPolicyIDs(ctx, []string{policy.ID(), uuid.NewString()})
		require.NoError(t, err)
		require.Len(t, found, 1)
		got := found[policy.ID()]
		require.Len(t, got.Inputs, 1)
		require.Equal(t, "issue", got.Inputs[0].Subject)
		require.Len(t, got.Rules, 2)
		require.Equal(t, config.Rules[0].ID, got.Rules[0].ID)
		require.Equal(t, "Ticket and requester", got.Rules[0].Name)
		linked := got.Rules[0].Conditions[0]
		require.Equal(t, "issue", linked.Subject)
		require.Equal(t, connectionID, *linked.ConnectionID)
		require.Equal(t, []string{"Done"}, linked.Values)
		require.Equal(t, models.AutoApprovalSubjectRequester, got.Rules[0].Conditions[1].Subject)
		require.Nil(t, got.Rules[0].Conditions[1].ConnectionID)
		require.Equal(t, []string{user}, got.Rules[0].Conditions[1].Values)
		require.Equal(t, models.AutoApprovalSubjectDevicePosture, got.Rules[1].Conditions[0].Subject)

		require.NoError(t, s.AutoApproval.Replace(ctx, policy.ID(), &models.AutoApprovalConfig{}))
		found, err = s.AutoApproval.FindByPolicyIDs(ctx, []string{policy.ID()})
		require.NoError(t, err)
		require.Empty(t, found)
	})

	t.Run("no policy ids find nothing", func(t *testing.T) {
		found, err := s.AutoApproval.FindByPolicyIDs(ctx, nil)
		require.NoError(t, err)
		require.Empty(t, found)
	})
}
