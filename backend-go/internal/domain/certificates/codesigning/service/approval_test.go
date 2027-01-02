package service_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/service"
	codesigningtest "github.com/infisical/api/internal/domain/certificates/codesigning/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeApprovals struct {
	policies    map[uuid.UUID]*models.ApprovalPolicy
	scopes      map[uuid.UUID]uuid.UUID
	withdrawn   []uuid.UUID
	changed     []policyChange
	opened      []models.SigningApproval
	preApproved []preApproved
}

type policyChange struct {
	id          uuid.UUID
	steps       []models.ApprovalStep
	maxSignings *int
	maxWindow   *string
}

type preApproved struct {
	data  models.SigningRequestData
	grant models.GrantSpec
}

func (a *fakeApprovals) ChangeSigningPolicy(_ context.Context, id uuid.UUID, steps []models.ApprovalStep, maxSignings *int, maxWindow *string) error {
	a.changed = append(a.changed, policyChange{id: id, steps: steps, maxSignings: maxSignings, maxWindow: maxWindow})
	return nil
}

func (a *fakeApprovals) ListPendingSigningRequests(_ context.Context, _ *auth.Identity, _ string) ([]models.SigningApproval, error) {
	return a.opened, nil
}

func (a *fakeApprovals) OpenSigningRequest(_ context.Context, in *service.OpenSigningRequestInput) (*models.SigningApproval, error) {
	scopeType, policyID, signerID := models.SignerApprovalScope, in.Data.ApprovalPolicyID, in.Data.SignerID
	opened := models.SigningApproval{
		ID: uuid.New(), PolicyID: &policyID, ScopeType: &scopeType, ScopeID: &signerID, Data: in.Data, Record: json.RawMessage(`{}`),
	}
	a.opened = append(a.opened, opened)
	return &opened, nil
}

func (a *fakeApprovals) PreApproveSigning(_ context.Context, in *service.OpenSigningRequestInput, grant models.GrantSpec) (*service.PreApproval, error) {
	a.preApproved = append(a.preApproved, preApproved{data: in.Data, grant: grant})
	return &service.PreApproval{RequestID: uuid.New(), Request: []byte(`{}`), Grant: []byte(`{}`)}, nil
}

func (a *fakeApprovals) FindSigningPolicy(_ context.Context, id uuid.UUID) (*models.ApprovalPolicy, error) {
	return a.policies[id], nil
}

func (a *fakeApprovals) FindRequestScope(_ context.Context, id uuid.UUID) (*uuid.UUID, bool, error) {
	scope, ok := a.scopes[id]
	if !ok {
		return nil, false, nil
	}
	return &scope, true, nil
}

func (a *fakeApprovals) WithdrawSigningRequest(_ context.Context, _ *auth.Identity, id uuid.UUID) error {
	a.withdrawn = append(a.withdrawn, id)
	return nil
}

func (e *env) seedWithPolicy(policy *models.ApprovalPolicy) models.Record {
	rec := models.Record{
		ID: uuid.New(), ProjectID: "project-1", Name: "release-signer", Status: models.StatusActive, OwnerOrgID: e.actor.OrgID,
		ApprovalPolicyID: &policy.ID, CreatedAt: now, UpdatedAt: now,
	}
	if e.approvals.policies == nil {
		e.approvals.policies = map[uuid.UUID]*models.ApprovalPolicy{}
	}
	e.approvals.policies[policy.ID] = policy
	return e.store.SeedSigner(rec)
}

func requireErrStatus(t *testing.T, err error, status int) *errutil.Error {
	t.Helper()
	require.Error(t, err)
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, status, e.Status)
	return e
}

func TestGetApprovalPolicy_ReturnsStepsAndLimits(t *testing.T) {
	e := newEnv(t, models.RoleOperator)
	policy := &models.ApprovalPolicy{
		ID: uuid.New(), MaxSignings: ptr(3),
		Steps: []models.ApprovalStep{{RequiredApprovals: 1, Approvers: []models.ApprovalApprover{{Type: "user", ID: "u1"}}}},
	}
	rec := e.seedWithPolicy(policy)

	got, err := e.svc.GetApprovalPolicy(context.Background(), e.actor, rec.ID)
	require.NoError(t, err)
	require.True(t, got.HasSteps())
	require.Equal(t, 3, *got.MaxSignings)
}

func TestGetApprovalPolicy_RefusesSignerWithoutPolicyBeforePermission(t *testing.T) {
	e := newEnv(t, models.RoleOperator)
	rec := e.seed(models.StatusActive, true)

	_, err := e.svc.GetApprovalPolicy(context.Background(), e.actor, rec.ID)
	appErr := requireErrStatus(t, err, 400)
	require.Contains(t, appErr.Message, "does not have an approval policy")
	require.Zero(t, e.perm.calls)
}

func TestGetApprovalPolicy_RemovedPolicyIsNotFound(t *testing.T) {
	e := newEnv(t, models.RoleOperator)
	rec := e.seedWithPolicy(&models.ApprovalPolicy{ID: uuid.New()})
	delete(e.approvals.policies, *rec.ApprovalPolicyID)

	_, err := e.svc.GetApprovalPolicy(context.Background(), e.actor, rec.ID)
	appErr := requireErrStatus(t, err, 404)
	require.Equal(t, "Policy for signer 'release-signer' has been removed.", appErr.Message)
}

func TestListRequests_FiltersRevokedToCancelledAndRejected(t *testing.T) {
	e := newEnv(t, models.RoleAuditor)
	rec := e.seedWithPolicy(&models.ApprovalPolicy{ID: uuid.New()})
	seed := func(status string, minutes int, grant *models.GrantOutcome) uuid.UUID {
		return e.store.SeedSignerRequest(codesigningtest.SignerRequestFixture{
			ProjectID: rec.ProjectID, OrgID: e.actor.OrgID, SignerID: rec.ID, Status: status,
			CreatedAt: now.Add(time.Duration(minutes) * time.Minute), Grant: grant,
		})
	}
	seed("pending", 1, nil)
	rejected := seed("rejected", 2, nil)
	future := time.Now().Add(time.Hour)
	revoked := seed("approved", 3, &models.GrantOutcome{Status: "revoked", ExpiresAt: &future, RevokedAt: &now})

	got, total, err := e.svc.ListRequests(context.Background(), e.actor, rec.ID, &service.ListRequestsInput{
		Statuses: models.ParseRequestStatusFilters("revoked, bogus"), Limit: 25,
	})
	require.NoError(t, err)
	require.Equal(t, 2, total)
	require.Equal(t, []uuid.UUID{revoked, rejected}, []uuid.UUID{got[0].ID, got[1].ID})

	_, total, err = e.svc.ListRequests(context.Background(), e.actor, rec.ID, &service.ListRequestsInput{
		Statuses: models.ParseRequestStatusFilters("bogus"), Limit: 25,
	})
	require.NoError(t, err)
	require.Equal(t, 3, total, "a filter naming no known status lists everything")
}

func TestListRequests_RefusesActorWithoutRead(t *testing.T) {
	e := newEnv(t, models.RoleOperator)
	e.perm.access = models.Access{ProjectMember: true}
	rec := e.seedWithPolicy(&models.ApprovalPolicy{ID: uuid.New()})

	_, _, err := e.svc.ListRequests(context.Background(), e.actor, rec.ID, &service.ListRequestsInput{Limit: 25})
	requireErrStatus(t, err, 403)
}

func TestRevokeRequest_WithdrawsTheSignersRequest(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	rec := e.seedWithPolicy(&models.ApprovalPolicy{ID: uuid.New()})
	requestID := uuid.New()
	e.approvals.scopes = map[uuid.UUID]uuid.UUID{requestID: rec.ID}

	signer, err := e.svc.RevokeRequest(context.Background(), e.actor, rec.ID, requestID)
	require.NoError(t, err)
	require.Equal(t, rec.ID, signer.ID())
	require.Equal(t, []uuid.UUID{requestID}, e.approvals.withdrawn)
}

func TestRevokeRequest_RequestOnAnotherSignerIsNotFoundAndNothingIsWithdrawn(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	rec := e.seedWithPolicy(&models.ApprovalPolicy{ID: uuid.New()})
	requestID := uuid.New()
	e.approvals.scopes = map[uuid.UUID]uuid.UUID{requestID: uuid.New()}

	_, err := e.svc.RevokeRequest(context.Background(), e.actor, rec.ID, requestID)
	appErr := requireErrStatus(t, err, 404)
	require.Equal(t, "Request '"+requestID.String()+"' not found on this signer.", appErr.Message)
	require.Empty(t, e.approvals.withdrawn)

	_, err = e.svc.RevokeRequest(context.Background(), e.actor, rec.ID, uuid.New())
	requireErrStatus(t, err, 404)
	require.Empty(t, e.approvals.withdrawn)
}

func TestRevokeRequest_RefusesAuditorAndWithdrawsNothing(t *testing.T) {
	e := newEnv(t, models.RoleAuditor)
	rec := e.seedWithPolicy(&models.ApprovalPolicy{ID: uuid.New()})
	requestID := uuid.New()
	e.approvals.scopes = map[uuid.UUID]uuid.UUID{requestID: rec.ID}

	_, err := e.svc.RevokeRequest(context.Background(), e.actor, rec.ID, requestID)
	requireErrStatus(t, err, 403)
	require.Empty(t, e.approvals.withdrawn)
}
