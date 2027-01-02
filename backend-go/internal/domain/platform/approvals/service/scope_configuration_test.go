package service_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/platform/auth"
)

func TestScopeConfiguration(t *testing.T) {
	h := newHarness(t)
	folder := models.PolicyScopePamFolder
	h.svc.RegisterType(&service.Type{
		Name: "pam-access", OnePerScope: true, RequiredScope: &folder, SupportsBreakGlass: true,
		AutoApproval: models.AutoApprovalFeatures{Enabled: true, DevicePosture: true},
		Scopes: []service.Scope{{
			Type:             folder,
			ResolveProjectID: func(context.Context, string) (string, error) { return h.projectID, nil },
			AssertCanManagePolicies: func(_ context.Context, actor *auth.Identity, _, _ string, _ models.PolicyManagementAction) error {
				return h.project.AssertOrgMember(context.Background(), actor, h.admin.OrgID.String())
			},
		}},
	})
	ctx := t.Context()
	folderID := uuid.NewString()
	steps := []models.PolicyStep{{RequiredApprovals: 1, Approvers: []models.Approver{models.UserApprover(h.approver)}}}
	bypassers := []models.Approver{models.UserApprover(h.admin.ActorID.String())}
	in := &service.SetScopeConfigurationInput{
		Name: "folder policy", Conditions: json.RawMessage(`{}`), Constraints: json.RawMessage(`{}`), Steps: steps, Bypassers: &bypassers,
	}

	empty, err := h.svc.GetScopeConfiguration(ctx, h.admin, "pam-access", folder, folderID)
	require.NoError(t, err)
	require.Empty(t, empty.Steps)
	require.Nil(t, empty.AutoApproval)
	_, err = h.svc.GetScopeConfiguration(ctx, h.outsider, "pam-access", folder, folderID)
	requireError(t, err, 403, "User has insufficient privileges")

	_, err = h.svc.SetScopeConfiguration(ctx, h.outsider, "pam-access", folder, folderID, in)
	requireError(t, err, 403, "User has insufficient privileges")
	requestable, err := h.svc.GetRequestableScopes(ctx, "pam-access", folder, []string{folderID})
	require.NoError(t, err)
	require.Empty(t, requestable)

	policyID, err := h.svc.SetScopeConfiguration(ctx, h.admin, "pam-access", folder, folderID, in)
	require.NoError(t, err)
	require.NotNil(t, policyID)
	config, err := h.svc.GetScopeConfiguration(ctx, h.admin, "pam-access", folder, folderID)
	require.NoError(t, err)
	require.Equal(t, steps, config.Steps)
	require.Equal(t, bypassers, config.Bypassers)

	requestable, err = h.svc.GetRequestableScopes(ctx, "pam-access", folder, []string{folderID, uuid.NewString()})
	require.NoError(t, err)
	require.Len(t, requestable, 1)
	require.True(t, requestable[0].HasApprovers)
	bypassable, err := h.svc.GetBypassableScopeIDs(ctx, h.admin, "pam-access", folder, []string{folderID})
	require.NoError(t, err)
	require.Equal(t, []string{folderID}, bypassable)
	machine := *h.admin
	machine.Actor = auth.ActorTypeIdentity
	bypassable, err = h.svc.GetBypassableScopeIDs(ctx, &machine, "pam-access", folder, []string{folderID})
	require.NoError(t, err)
	require.Empty(t, bypassable)

	device := &models.AutoApprovalConfig{Rules: []models.AutoApprovalRule{{Name: "Device", Conditions: []models.AutoApprovalCondition{{
		Subject: models.AutoApprovalSubjectDevicePosture, Constraint: "passes", Values: []string{}, ContextConnectionIDs: []string{},
	}}}}}
	updatedID, err := h.svc.SetScopeConfiguration(ctx, h.admin, "pam-access", folder, folderID, &service.SetScopeConfigurationInput{
		Steps: []models.PolicyStep{}, AutoApproval: device,
	})
	require.NoError(t, err)
	require.Equal(t, *policyID, *updatedID)
	config, err = h.svc.GetScopeConfiguration(ctx, h.admin, "pam-access", folder, folderID)
	require.NoError(t, err)
	require.Empty(t, config.Steps)
	require.True(t, config.AutoApproval.HasRules())
	requestable, err = h.svc.GetRequestableScopes(ctx, "pam-access", folder, []string{folderID})
	require.NoError(t, err)
	require.Len(t, requestable, 1)
	require.False(t, requestable[0].HasApprovers)

	// Omitting the config keeps the stored rules, so the policy stays.
	keptID, err := h.svc.SetScopeConfiguration(ctx, h.admin, "pam-access", folder, folderID, &service.SetScopeConfigurationInput{Steps: []models.PolicyStep{}})
	require.NoError(t, err)
	require.Equal(t, *policyID, *keptID)

	deletedID, err := h.svc.SetScopeConfiguration(ctx, h.admin, "pam-access", folder, folderID, &service.SetScopeConfigurationInput{
		Steps: []models.PolicyStep{}, AutoApproval: &models.AutoApprovalConfig{},
	})
	require.NoError(t, err)
	require.Equal(t, *policyID, *deletedID)
	config, err = h.svc.GetScopeConfiguration(ctx, h.admin, "pam-access", folder, folderID)
	require.NoError(t, err)
	require.Empty(t, config.Steps)
	none, err := h.svc.SetScopeConfiguration(ctx, h.admin, "pam-access", folder, folderID, &service.SetScopeConfigurationInput{Steps: []models.PolicyStep{}})
	require.NoError(t, err)
	require.Nil(t, none)
}
