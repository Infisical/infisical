package service_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/service"
)

func stepPolicy(maxSignings *int, maxWindow *string) *models.ApprovalPolicy {
	return &models.ApprovalPolicy{
		ID: uuid.New(), MaxSignings: maxSignings, MaxWindowDuration: maxWindow,
		Steps: []models.ApprovalStep{{RequiredApprovals: 1, Approvers: []models.ApprovalApprover{{Type: "user", ID: "u1"}}}},
	}
}

func TestRequestToSign_OpensRequestWithPolicyLimits(t *testing.T) {
	e := newEnv(t, models.RoleOperator)
	rec := e.seedWithPolicy(stepPolicy(ptr(5), ptr("4h")))

	_, approval, err := e.svc.RequestToSign(context.Background(), e.actor, rec.ID, &service.RequestToSignInput{
		Justification: "release", Limits: models.SigningLimits{Signings: ptr(2)},
	})
	require.NoError(t, err)
	require.Len(t, e.approvals.opened, 1)
	require.Equal(t, approval.ID, e.approvals.opened[0].ID)
	require.Equal(t, 2, *approval.Data.RequestedSignings)
	require.Equal(t, "4h", *approval.Data.RequestedWindowDuration)
}

func TestRequestToSign_ReturnsPendingDuplicateForSameScope(t *testing.T) {
	e := newEnv(t, models.RoleOperator)
	rec := e.seedWithPolicy(stepPolicy(ptr(5), nil))
	in := &service.RequestToSignInput{
		Justification: "release", Limits: models.SigningLimits{Signings: ptr(1)},
		Scope: &models.RequestedScope{SigningScope: models.SigningScope{Hostname: ptr("build-01")}},
	}

	_, first, err := e.svc.RequestToSign(context.Background(), e.actor, rec.ID, in)
	require.NoError(t, err)
	in.Scope.Hostname = ptr(" build-01 ")
	_, second, err := e.svc.RequestToSign(context.Background(), e.actor, rec.ID, in)
	require.NoError(t, err)
	require.Equal(t, first.ID, second.ID)
	require.Len(t, e.approvals.opened, 1)
}

func TestRequestToSign_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		role    models.Role
		policy  *models.ApprovalPolicy
		limits  models.SigningLimits
		status  int
		message string
	}{
		{name: "policy without steps", role: models.RoleOperator, policy: &models.ApprovalPolicy{ID: uuid.New()},
			limits: models.SigningLimits{Signings: ptr(1)}, status: 400, message: "This signer does not require approval. You can sign directly."},
		{name: "no limits", role: models.RoleOperator, policy: stepPolicy(ptr(5), nil),
			status: 400, message: "Provide at least one of requestedSignings or requestedWindowDuration."},
		{name: "over max signings", role: models.RoleOperator, policy: stepPolicy(ptr(5), nil),
			limits: models.SigningLimits{Signings: ptr(6)}, status: 400, message: "Requested signatures (6) exceed the policy limit of 5."},
		{name: "window over max", role: models.RoleOperator, policy: stepPolicy(nil, ptr("1h")),
			limits: models.SigningLimits{Window: ptr("2h")}, status: 400, message: "Requested signing window exceeds the policy maximum of 1h."},
		{name: "auditor", role: models.RoleAuditor, policy: stepPolicy(ptr(5), nil),
			limits: models.SigningLimits{Signings: ptr(1)}, status: 403},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, tc.role)
			rec := e.seedWithPolicy(tc.policy)
			_, _, err := e.svc.RequestToSign(context.Background(), e.actor, rec.ID, &service.RequestToSignInput{
				Justification: "release", Limits: tc.limits,
			})
			appErr := requireErrStatus(t, err, tc.status)
			if tc.message != "" {
				require.Equal(t, tc.message, appErr.Message)
			}
			require.Empty(t, e.approvals.opened)
		})
	}
}

func TestPreApprove_IssuesGrantForOperator(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	rec := e.seedWithPolicy(stepPolicy(ptr(5), nil))
	grantee := uuid.New()
	e.store.SeedMember(rec.ProjectID, rec.ID, models.MemberRef{Kind: models.MemberUser, ID: grantee}, string(models.RoleOperator))

	_, result, err := e.svc.PreApprove(context.Background(), e.actor, rec.ID, &service.PreApproveInput{
		GranteeUserID: &grantee, Justification: "hotfix", Limits: models.SigningLimits{Signings: ptr(3)},
	})
	require.NoError(t, err)
	require.NotEqual(t, uuid.Nil, result.RequestID)
	require.Len(t, e.approvals.preApproved, 1)
	require.Equal(t, 3, *e.approvals.preApproved[0].data.RequestedSignings)
	require.Nil(t, e.approvals.preApproved[0].grant.ExpiresAt)
}

func TestPreApprove_Rejections(t *testing.T) {
	cases := []struct {
		name     string
		role     models.Role
		grantee  models.Role
		noTarget bool
		status   int
		message  string
	}{
		{name: "no grantee", role: models.RoleAdmin, noTarget: true, status: 400, message: "granteeUserId or granteeIdentityId is required."},
		{name: "not a member", role: models.RoleAdmin, status: 400, message: "Grantee is not a member of this signer."},
		{name: "auditor grantee", role: models.RoleAdmin, grantee: models.RoleAuditor, status: 400,
			message: "Grantee must be an Administrator or Operator on this signer."},
		{name: "operator cannot pre-approve", role: models.RoleOperator, grantee: models.RoleOperator, status: 403},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, tc.role)
			rec := e.seedWithPolicy(stepPolicy(ptr(5), nil))
			grantee := uuid.New()
			if tc.grantee != "" {
				e.store.SeedMember(rec.ProjectID, rec.ID, models.MemberRef{Kind: models.MemberUser, ID: grantee}, string(tc.grantee))
			}
			in := &service.PreApproveInput{Justification: "hotfix", Limits: models.SigningLimits{Signings: ptr(1)}}
			if !tc.noTarget {
				in.GranteeUserID = &grantee
			}
			_, _, err := e.svc.PreApprove(context.Background(), e.actor, rec.ID, in)
			appErr := requireErrStatus(t, err, tc.status)
			if tc.message != "" {
				require.Equal(t, tc.message, appErr.Message)
			}
			require.Empty(t, e.approvals.preApproved)
		})
	}
}

func TestUpdateApprovalPolicy_ChangesStepsAndLimits(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	rec := e.seedWithPolicy(&models.ApprovalPolicy{ID: uuid.New()})
	approver := uuid.New()
	e.store.SeedMember(rec.ProjectID, rec.ID, models.MemberRef{Kind: models.MemberUser, ID: approver}, string(models.RoleAdmin))

	_, _, err := e.svc.UpdateApprovalPolicy(context.Background(), e.actor, rec.ID, &models.PolicyChange{
		MaxSignings: ptr(2),
		Steps:       []models.PolicyStepInput{{StepNumber: 1, RequiredApprovals: 1, ApproverUserIDs: []uuid.UUID{approver}}},
	})
	require.NoError(t, err)
	require.Len(t, e.approvals.changed, 1)
	require.Len(t, e.approvals.changed[0].steps, 1)
	require.Equal(t, 2, *e.approvals.changed[0].maxSignings)
}

func TestUpdateApprovalPolicy_Rejections(t *testing.T) {
	cases := []struct {
		name string
		role models.Role
		step models.PolicyStepInput
		code int
	}{
		{name: "approver not a member", role: models.RoleAdmin,
			step: models.PolicyStepInput{StepNumber: 1, RequiredApprovals: 1, ApproverUserIDs: []uuid.UUID{uuid.New()}}, code: 400},
		{name: "operator lacks manage-policy", role: models.RoleOperator,
			step: models.PolicyStepInput{StepNumber: 1, RequiredApprovals: 1}, code: 403},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, tc.role)
			rec := e.seedWithPolicy(&models.ApprovalPolicy{ID: uuid.New()})
			_, _, err := e.svc.UpdateApprovalPolicy(context.Background(), e.actor, rec.ID, &models.PolicyChange{
				MaxSignings: ptr(2), Steps: []models.PolicyStepInput{tc.step},
			})
			requireErrStatus(t, err, tc.code)
			require.Empty(t, e.approvals.changed)
		})
	}
}
