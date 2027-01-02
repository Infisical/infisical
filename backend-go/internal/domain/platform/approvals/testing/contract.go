package approvalstest

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/errutil"
)

// Fixture is what the contract needs to exist before it writes approval rows: a project in an organization
// and three users (real rows for Postgres, any unique ids for the fake).
type Fixture struct {
	ProjectID string
	OrgID     string
	UserIDs   [3]string
	ScopeID   string
	// ConnectionID is an App Connection in OrgID, for delegated approval policies.
	ConnectionID string
}

func strPtr(s string) *string { return &s }

func contractPolicy(t *testing.T, fx *Fixture, policyType string) *models.Policy {
	t.Helper()
	policy, err := models.NewPolicy(&models.NewPolicyInput{
		ProjectID: fx.ProjectID, OrganizationID: fx.OrgID, Type: policyType, Name: "contract policy",
		MaxRequestTTL: strPtr("1h"), Conditions: json.RawMessage(`{"paths": ["/a"]}`), Constraints: json.RawMessage(`{}`),
		Steps: []models.PolicyStep{
			{Name: strPtr("first"), RequiredApprovals: 1, Approvers: []models.Approver{models.UserApprover(fx.UserIDs[0])}},
			{RequiredApprovals: 1, Approvers: []models.Approver{models.UserApprover(fx.UserIDs[1])}},
		},
		Bypassers: []models.Approver{models.UserApprover(fx.UserIDs[2])},
		ScopeType: strPtr("project"), ScopeID: strPtr(fx.ScopeID),
	}, time.Now())
	require.NoError(t, err)
	return policy
}

func contractRequest(fx *Fixture, policy *models.Policy, expiresAt *time.Time) *models.Request {
	return models.OpenRequest(&models.OpenRequestInput{
		ProjectID: fx.ProjectID, OrganizationID: fx.OrgID,
		Policy: models.RequestPolicy{
			ID: policy.ID(), Type: policy.Type(), ScopeType: policy.ScopeType(), ScopeID: policy.ScopeID(), Steps: policy.Steps(),
		},
		Requester: models.UserRequester(fx.UserIDs[2], "Requester", "requester@example.com"),
		Payload:   json.RawMessage(`{"resource": "db"}`),
		ExpiresAt: expiresAt,
	}, time.Now())
}

func requireConflict(t *testing.T, err error, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, 409, apiErr.Status)
	require.Equal(t, message, apiErr.Message)
}

// RunStoreContract is the behavior every implementation of the approval stores must have.
func RunStoreContract(t *testing.T, s *store.Stores, newFixture func(t *testing.T) Fixture) {
	t.Helper()
	ctx := t.Context()

	t.Run("policy round-trips with steps, approvers and bypassers", func(t *testing.T) {
		fx := newFixture(t)
		policy := contractPolicy(t, &fx, "cert-request")
		created, err := s.Policies.Create(ctx, policy)
		require.NoError(t, err)
		rec := created.Record()
		require.Equal(t, policy.ID(), rec.ID)
		require.JSONEq(t, `{"paths": ["/a"]}`, string(rec.Conditions))
		require.JSONEq(t, `{}`, string(rec.Constraints))
		require.Equal(t, policy.Steps(), rec.Steps)
		require.Equal(t, policy.Bypassers(), rec.Bypassers)
		require.Equal(t, models.EnforcementHard, rec.EnforcementLevel)

		found, err := s.Policies.FindByID(ctx, policy.ID())
		require.NoError(t, err)
		require.Equal(t, rec.Steps, found.Steps())

		inScope, err := s.Policies.FindOneInScope(ctx, "cert-request", strPtr("project"), strPtr(fx.ScopeID))
		require.NoError(t, err)
		require.Equal(t, policy.ID(), inScope.ID())

		listed, err := s.Policies.ListByScope(ctx, store.PolicyFilter{Type: "cert-request", ProjectID: fx.ProjectID, Scope: store.AnyScope()})
		require.NoError(t, err)
		require.Len(t, listed, 1)
		unscoped, err := s.Policies.ListByScope(ctx, store.PolicyFilter{Type: "cert-request", ProjectID: fx.ProjectID})
		require.NoError(t, err)
		require.Empty(t, unscoped)
		otherType, err := s.Policies.ListByScope(ctx, store.PolicyFilter{Type: "cert-deletion", ProjectID: fx.ProjectID, Scope: store.AnyScope()})
		require.NoError(t, err)
		require.Empty(t, otherType)
	})

	t.Run("missing rows are nil, not errors", func(t *testing.T) {
		missing := "00000000-0000-4000-8000-000000000000"
		policy, err := s.Policies.FindByID(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, policy)
		request, err := s.Requests.FindByID(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, request)
		grant, err := s.Grants.FindByID(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, grant)

		request, err = s.Requests.FindByIDPrimary(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, request)
		grant, err = s.Grants.FindByIDPrimary(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, grant)
		requests, err := s.Requests.ListByIDsPrimary(ctx, nil)
		require.NoError(t, err)
		require.Empty(t, requests)
	})

	t.Run("grant list inherits request scope", func(t *testing.T) {
		fx := newFixture(t)
		policy, err := s.Policies.Create(ctx, contractPolicy(t, &fx, "cert-request"))
		require.NoError(t, err)
		request, err := s.Requests.Create(ctx, contractRequest(&fx, policy, nil))
		require.NoError(t, err)
		fresh, err := s.Requests.ListByIDsPrimary(ctx, []string{request.ID()})
		require.NoError(t, err)
		require.Len(t, fresh, 1)
		require.Equal(t, request.ID(), fresh[0].ID())

		grant, err := s.Grants.Create(ctx, models.IssueGrant(request, json.RawMessage(`{}`), nil, nil, time.Now()))
		require.NoError(t, err)
		filter := store.GrantFilter{
			Type: policy.Type(), ProjectID: fx.ProjectID, Scope: &store.ScopeFilter{Type: policy.ScopeType(), ID: policy.ScopeID()},
		}
		scoped, err := s.Grants.List(ctx, filter)
		require.NoError(t, err)
		require.Len(t, scoped, 1)
		require.Equal(t, grant.ID(), scoped[0].ID())
		filter.Scope = &store.ScopeFilter{}
		unscoped, err := s.Grants.List(ctx, filter)
		require.NoError(t, err)
		require.Empty(t, unscoped)
	})

	t.Run("a second pam-access policy for one scope is refused", func(t *testing.T) {
		fx := newFixture(t)
		_, err := s.Policies.Create(ctx, contractPolicy(t, &fx, "pam-access"))
		require.NoError(t, err)
		_, err = s.Policies.Create(ctx, contractPolicy(t, &fx, "pam-access"))
		require.ErrorContains(t, err, "An approval policy already governs this scope. Update it instead of creating another.")
		listed, err := s.Policies.ListByScope(ctx, store.PolicyFilter{Type: "pam-access", ProjectID: fx.ProjectID, Scope: store.AnyScope()})
		require.NoError(t, err)
		require.Len(t, listed, 1)
	})

	t.Run("policy save writes only what changed", func(t *testing.T) {
		fx := newFixture(t)
		created, err := s.Policies.Create(ctx, contractPolicy(t, &fx, "cert-request"))
		require.NoError(t, err)

		newSteps := []models.PolicyStep{{RequiredApprovals: 1, Approvers: []models.Approver{models.UserApprover(fx.UserIDs[2])}}}
		soft := models.EnforcementSoft
		require.NoError(t, created.Edit(&models.PolicyEdit{Name: strPtr("renamed"), EnforcementLevel: &soft, Steps: &newSteps, ClearMaxRequestTTL: true}))
		saved, err := s.Policies.Save(ctx, created)
		require.NoError(t, err)
		require.Equal(t, "renamed", saved.Name())
		require.Equal(t, models.EnforcementSoft, saved.EnforcementLevel())
		require.Nil(t, saved.MaxRequestTTL())
		require.Equal(t, newSteps, saved.Steps())
		require.Len(t, saved.Bypassers(), 1)
		require.JSONEq(t, `{"paths": ["/a"]}`, string(saved.Conditions()))

		require.NoError(t, s.Policies.DeleteByID(ctx, saved.ID()))
		gone, err := s.Policies.FindByID(ctx, saved.ID())
		require.NoError(t, err)
		require.Nil(t, gone)
	})

	t.Run("request round-trips and records decisions", func(t *testing.T) {
		fx := newFixture(t)
		policy, err := s.Policies.Create(ctx, contractPolicy(t, &fx, "cert-request"))
		require.NoError(t, err)
		created, err := s.Requests.Create(ctx, contractRequest(&fx, policy, nil))
		require.NoError(t, err)
		require.Equal(t, models.RequestStatusPending, created.Status())
		require.JSONEq(t, `{"resource": "db"}`, string(created.Payload()))
		require.Len(t, created.Steps(), 2)
		require.Equal(t, []models.Approver{models.UserApprover(fx.UserIDs[0])}, created.Steps()[0].Approvers)
		require.Equal(t, models.StepStatusInProgress, created.Steps()[0].Status)

		outcome, err := created.Approve(models.NewApproverIdentity(fx.UserIDs[0], nil), strPtr("fine"), time.Now())
		require.NoError(t, err)
		require.Equal(t, models.ReviewStepAdvanced, outcome.Kind)
		saved, err := s.Requests.Save(ctx, created)
		require.NoError(t, err)
		require.Equal(t, 2, saved.CurrentStepNumber())
		require.Equal(t, models.StepStatusCompleted, saved.Steps()[0].Status)
		require.Len(t, saved.Steps()[0].Approvals, 1)
		require.Equal(t, "fine", *saved.Steps()[0].Approvals[0].Comment)

		_, err = saved.Approve(models.NewApproverIdentity(fx.UserIDs[1], nil), nil, time.Now())
		require.NoError(t, err)
		approved, err := s.Requests.Save(ctx, saved)
		require.NoError(t, err)
		require.Equal(t, models.RequestStatusApproved, approved.Status())

		status := models.RequestStatusApproved
		listed, err := s.Requests.List(ctx, store.RequestFilter{Type: "cert-request", ProjectID: fx.ProjectID, Status: &status, Scope: store.AnyScope()})
		require.NoError(t, err)
		require.Len(t, listed, 1)
		pending, err := s.Requests.ListPendingByRequester(ctx, "cert-request", fx.ProjectID, store.RequesterFilter{ID: fx.UserIDs[2]})
		require.NoError(t, err)
		require.Empty(t, pending)
	})

	t.Run("a stale request save is refused and changes nothing", func(t *testing.T) {
		fx := newFixture(t)
		policy, err := s.Policies.Create(ctx, contractPolicy(t, &fx, "cert-request"))
		require.NoError(t, err)
		created, err := s.Requests.Create(ctx, contractRequest(&fx, policy, nil))
		require.NoError(t, err)

		winner, err := s.Requests.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.NoError(t, winner.Cancel())
		_, err = s.Requests.Save(ctx, winner)
		require.NoError(t, err)

		_, err = created.Approve(models.NewApproverIdentity(fx.UserIDs[0], nil), nil, time.Now())
		require.NoError(t, err)
		_, err = s.Requests.Save(ctx, created)
		requireConflict(t, err, "Request is not pending")

		stored, err := s.Requests.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.Equal(t, models.RequestStatusCancelled, stored.Status())
		require.Equal(t, 1, stored.CurrentStepNumber())
		require.Empty(t, stored.Steps()[0].Approvals)
	})

	t.Run("pending requests close by policy and by expiry", func(t *testing.T) {
		fx := newFixture(t)
		policy, err := s.Policies.Create(ctx, contractPolicy(t, &fx, "cert-request"))
		require.NoError(t, err)
		past := time.Now().Add(-time.Hour)
		overdue, err := s.Requests.Create(ctx, contractRequest(&fx, policy, &past))
		require.NoError(t, err)

		expired, err := s.Requests.CloseOverdue(ctx, time.Now(), 1000)
		require.NoError(t, err)
		ids := make([]string, 0, len(expired))
		for _, request := range expired {
			require.Equal(t, models.RequestStatusExpired, request.Status())
			ids = append(ids, request.ID())
		}
		require.Contains(t, ids, overdue.ID())

		open, err := s.Requests.Create(ctx, contractRequest(&fx, policy, nil))
		require.NoError(t, err)
		locked, err := s.Requests.ListPendingByPolicyForUpdate(ctx, policy.ID())
		require.NoError(t, err)
		require.Len(t, locked, 1)
		closed, err := s.Requests.ClosePendingByPolicy(ctx, policy.ID(), models.ClosureCancelled)
		require.NoError(t, err)
		require.Len(t, closed, 1)
		require.Equal(t, open.ID(), closed[0].ID())
		require.Equal(t, models.RequestStatusCancelled, closed[0].Status())

		require.NoError(t, s.Policies.DeleteByID(ctx, policy.ID()))
		orphan, err := s.Requests.FindByID(ctx, open.ID())
		require.NoError(t, err)
		require.Nil(t, orphan.PolicyID())
	})

	t.Run("grant is issued, listed and revoked once", func(t *testing.T) {
		fx := newFixture(t)
		policy, err := s.Policies.Create(ctx, contractPolicy(t, &fx, "pam-access"))
		require.NoError(t, err)
		request, err := s.Requests.Create(ctx, contractRequest(&fx, policy, nil))
		require.NoError(t, err)
		expiry := time.Now().Add(time.Hour)
		created, err := s.Grants.Create(ctx, models.IssueGrant(request, json.RawMessage(`{"accountId": "a"}`), &expiry, nil, time.Now()))
		require.NoError(t, err)
		require.Equal(t, models.GrantStatusActive, created.Status())
		require.JSONEq(t, `{"accountId": "a"}`, string(created.Attributes()))
		require.True(t, created.IsHeldBy(fx.UserIDs[2], false))

		active, err := s.Grants.ListActiveByPolicy(ctx, policy.ID())
		require.NoError(t, err)
		require.Len(t, active, 1)
		byRequest, err := s.Grants.ListByRequestIDs(ctx, []string{request.ID()})
		require.NoError(t, err)
		require.Len(t, byRequest, 1)
		mine, err := s.Grants.List(ctx, store.GrantFilter{Type: "pam-access", ProjectID: fx.ProjectID, Grantee: &store.RequesterFilter{ID: fx.UserIDs[2]}})
		require.NoError(t, err)
		require.Len(t, mine, 1)
		theirs, err := s.Grants.List(ctx, store.GrantFilter{Type: "pam-access", ProjectID: fx.ProjectID, Grantee: &store.RequesterFilter{ID: fx.UserIDs[0]}})
		require.NoError(t, err)
		require.Empty(t, theirs)

		stale, err := s.Grants.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.NoError(t, created.Revoke(strPtr(fx.UserIDs[0]), strPtr("done"), time.Now()))
		revoked, err := s.Grants.Save(ctx, created)
		require.NoError(t, err)
		require.Equal(t, models.GrantStatusRevoked, revoked.Status())
		require.Equal(t, "done", *revoked.Record().RevocationReason)

		require.NoError(t, stale.Expire())
		_, err = s.Grants.Save(ctx, stale)
		requireConflict(t, err, "Grant is not active")
		stored, err := s.Grants.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.Equal(t, models.GrantStatusRevoked, stored.Status())

		count, err := s.Grants.RevokeActiveByIDs(ctx, []string{created.ID()}, time.Now())
		require.NoError(t, err)
		require.Zero(t, count)
	})

	runDelegatedContract(t, s, newFixture)
	runAutoApprovalContract(t, s, newFixture)
	runScopeListContract(t, s, newFixture)
	runMaintenanceContract(t, s, newFixture)
}
