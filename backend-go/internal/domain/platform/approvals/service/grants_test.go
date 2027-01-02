package service_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func approveWithGrant(t *testing.T, h *harness) service.DecisionResult {
	t.Helper()
	r := createRequest(t, h)
	decision, err := h.svc.ApproveRequest(t.Context(), approver(h), fakeType, r.ID(), nil)
	require.NoError(t, err)
	require.NotNil(t, decision.Grant)
	return decision
}

func TestCheckPolicyMatch_OnlyUsableMatchingGrantSatisfiesPolicy(t *testing.T) {
	h := newHarness(t)
	registerPolicy(t, h, &service.Type{PrepareGrant: prepareGrant, MatchesGrant: func(attributes, inputs json.RawMessage) bool {
		return bytes.Equal(attributes, inputs)
	}},
		func(in *service.CreatePolicyInput) {
			in.Constraints = json.RawMessage(`{"constraints":{"accessDuration":{"max":"1h"}}}`)
		})
	data := requestInput(h).RequestData
	match, err := h.svc.CheckPolicyMatch(t.Context(), h.admin, fakeType, h.projectID, data)
	require.NoError(t, err)
	require.True(t, match.RequiresApproval)
	require.False(t, match.HasActiveGrant)
	require.JSONEq(t, `"1h"`, string(match.MaxAccessDuration))
	decision := approveWithGrant(t, h)
	match, err = h.svc.CheckPolicyMatch(t.Context(), h.admin, fakeType, h.projectID, data)
	require.NoError(t, err)
	require.False(t, match.RequiresApproval)
	require.True(t, match.HasActiveGrant)
	active, err := h.svc.HasActiveGrant(t.Context(), h.admin, fakeType, h.projectID, json.RawMessage(`{"resource":"two"}`))
	require.NoError(t, err)
	require.False(t, active)
	active, err = h.svc.HasActiveGrant(t.Context(), approver(h), fakeType, h.projectID, data)
	require.NoError(t, err)
	require.False(t, active)

	reason := "End access"
	revoked, request, err := h.svc.RevokeGrant(t.Context(), h.admin, fakeType, decision.Grant.ID(), &reason)
	require.NoError(t, err)
	require.Equal(t, decision.Request.ID(), request.ID())
	record := revoked.Record()
	require.Equal(t, models.GrantStatusRevoked, record.Status)
	require.Equal(t, h.admin.ActorID.String(), *record.RevokedByUserID)
	require.Equal(t, reason, *record.RevocationReason)
	_, _, err = h.svc.RevokeGrant(t.Context(), h.admin, fakeType, decision.Grant.ID(), nil)
	requireError(t, err, 400, "Grant is not active")
	require.Equal(t, record, matchingGrant(t, h, decision.Request).Record())
}

func TestRevokeGrant_GrantHookFailureRollsBack(t *testing.T) {
	h := newHarness(t)
	refusal := errors.New("could not end access")
	registerPolicy(t, h, &service.Type{PrepareGrant: prepareGrant,
		RevokeGrantsInTx: func(context.Context, *pgtx.Tx, string, []*models.Grant) error { return refusal },
	}, nil)
	approval := approveWithGrant(t, h)
	_, _, err := h.svc.RevokeGrant(t.Context(), h.admin, fakeType, approval.Grant.ID(), nil)
	require.ErrorIs(t, err, refusal)
	require.Equal(t, approval.Grant.Record(), matchingGrant(t, h, approval.Request).Record())
	_, err = h.svc.WithdrawRequest(t.Context(), h.admin, fakeType, approval.Request.ID(), nil)
	require.ErrorIs(t, err, refusal)
	require.Equal(t, approval.Grant.Record(), matchingGrant(t, h, approval.Request).Record())
	request, err := h.stores.Requests.FindByID(t.Context(), approval.Request.ID())
	require.NoError(t, err)
	require.Equal(t, approval.Request.Record(), request.Record())
}

func TestListGrants_ReportsExpirationWithoutWriting(t *testing.T) {
	h := newHarness(t)
	registerPolicy(t, h, &service.Type{
		PrepareGrant: func(context.Context, *models.Request, *string) (service.GrantSpec, error) {
			past := time.Now().Add(-time.Hour)
			return service.GrantSpec{ExpiresAt: &past}, nil
		},
	}, nil)
	scope := requestInput(h).ScopeInput
	grants, _, err := h.svc.ListGrants(t.Context(), h.admin, fakeType, scope)
	require.NoError(t, err)
	require.Empty(t, grants)
	approval := approveWithGrant(t, h)
	grants, _, err = h.svc.ListGrants(t.Context(), h.admin, fakeType, scope)
	require.NoError(t, err)
	require.Len(t, grants, 1)
	require.Equal(t, models.GrantStatusExpired, grants[0].Status)
	_, err = h.svc.GetGrant(t.Context(), h.outsider, fakeType, approval.Grant.ID())
	requireError(t, err, 403, "User has insufficient privileges")
	record, err := h.svc.GetGrant(t.Context(), h.admin, fakeType, approval.Grant.ID())
	require.NoError(t, err)
	require.Equal(t, grants[0], record)
	require.Equal(t, models.GrantStatusActive, matchingGrant(t, h, approval.Request).Status())
}

func TestConsumeGrant_OnlyExpiresOnceInCallerTransaction(t *testing.T) {
	h := newHarness(t)
	registerPolicy(t, h, &service.Type{PrepareGrant: prepareGrant}, nil)
	approved := approveWithGrant(t, h)
	refusal := errors.New("signing failed")
	consume := func(ctx context.Context, _ store.Stores, tx *pgtx.Tx) error {
		if err := h.svc.ConsumeGrant(ctx, tx, approved.Grant.ID()); err != nil {
			return err
		}
		return h.svc.ConsumeGrant(ctx, tx, approved.Grant.ID())
	}
	err := h.tx.Run(t.Context(), func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		if err := consume(ctx, st, tx); err != nil {
			return err
		}
		return refusal
	})
	require.ErrorIs(t, err, refusal)
	require.Equal(t, models.GrantStatusActive, matchingGrant(t, h, approved.Request).Status())
	require.NoError(t, h.tx.Run(t.Context(), consume))
	require.Equal(t, models.GrantStatusExpired, matchingGrant(t, h, approved.Request).Status())
}
