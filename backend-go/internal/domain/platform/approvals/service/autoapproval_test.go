package service_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
)

func requesterRule(name string, values ...string) models.AutoApprovalRule {
	return models.AutoApprovalRule{Name: name, Conditions: []models.AutoApprovalCondition{{
		Subject: models.AutoApprovalSubjectRequester, Constraint: "is-one-of", Values: values,
	}}}
}

func TestAutoApprovalConfig(t *testing.T) {
	const autoType = "pam-access"
	newAutoHarness := func(t *testing.T) *harness {
		h := newHarness(t)
		h.svc.RegisterType(&service.Type{
			Name: autoType, ProjectWide: true, AutoApproval: models.AutoApprovalFeatures{Enabled: true, DevicePosture: true},
		})
		return h
	}
	create := func(h *harness, policyType string, config *models.AutoApprovalConfig) (*models.Policy, error) {
		in := h.input()
		in.AutoApproval = config
		return h.svc.CreatePolicy(t.Context(), h.admin, policyType, in)
	}

	t.Run("stores built-in requester and device posture rules and reads them back", func(t *testing.T) {
		h := newAutoHarness(t)
		rule := requesterRule(" On call ", " user:"+h.approver, "user:"+h.approver)
		device := models.AutoApprovalRule{Name: "Managed laptop", Conditions: []models.AutoApprovalCondition{{
			Subject: models.AutoApprovalSubjectDevicePosture, Constraint: "passes",
		}}}
		policy, err := create(h, autoType, &models.AutoApprovalConfig{Rules: []models.AutoApprovalRule{rule, device}})
		require.NoError(t, err)
		configs, err := h.svc.AutoApprovalConfigs(t.Context(), policy)
		require.NoError(t, err)
		stored := configs[policy.ID()]
		require.Len(t, stored.Rules, 2)
		require.Equal(t, "On call", stored.Rules[0].Name)
		require.Equal(t, []string{"user:" + h.approver}, stored.Rules[0].Conditions[0].Values)
		require.Equal(t, models.AutoApprovalSubjectDevicePosture, stored.Rules[1].Conditions[0].Subject)

		_, err = h.svc.UpdatePolicy(t.Context(), h.admin, autoType, policy.ID(), &service.UpdatePolicyInput{
			AutoApproval: &models.AutoApprovalConfig{},
		})
		require.NoError(t, err)
		configs, err = h.svc.AutoApprovalConfigs(t.Context(), policy)
		require.NoError(t, err)
		require.Empty(t, configs)
	})

	rejections := []struct {
		name, policyType, message string
		config                    *models.AutoApprovalConfig
	}{
		{"a type without auto-approval", fakeType, "Auto-approval rules aren't available for " + fakeType + " policies",
			&models.AutoApprovalConfig{Rules: []models.AutoApprovalRule{requesterRule("r", "user:"+uuid.NewString())}}},
		{"an AI check", autoType, "Rule 'r': AI checks are not supported in this version",
			&models.AutoApprovalConfig{Rules: []models.AutoApprovalRule{{Name: "r", Conditions: []models.AutoApprovalCondition{{Subject: "ai", Constraint: "approves"}}}}}},
		{"an App Connection input", autoType, "Auto-approval checks on App Connections are not supported in this version",
			&models.AutoApprovalConfig{Inputs: []models.AutoApprovalInput{{ConnectionID: uuid.NewString(), Subject: "issue"}}}},
		{"a requester value that is neither user nor group", autoType, "Rule 'r': 'Requester is' takes users as 'user:<id>' and groups as 'group:<id>', and 'bob' is neither",
			&models.AutoApprovalConfig{Rules: []models.AutoApprovalRule{requesterRule("r", "bob")}}},
		{"a user outside the project", autoType, "",
			&models.AutoApprovalConfig{Rules: []models.AutoApprovalRule{requesterRule("r", "user:"+uuid.NewString())}}},
		{"a group outside the project", autoType, "",
			&models.AutoApprovalConfig{Rules: []models.AutoApprovalRule{requesterRule("r", "group:"+uuid.NewString())}}},
		{"two device checks", autoType, "Rule 'r' has more than one device posture check",
			&models.AutoApprovalConfig{Rules: []models.AutoApprovalRule{{Name: "r", Conditions: []models.AutoApprovalCondition{
				{Subject: "device-posture", Constraint: "passes"}, {Subject: "device-posture", Constraint: "passes"},
			}}}}},
	}
	for _, tc := range rejections {
		t.Run("rejects "+tc.name+" and stores nothing", func(t *testing.T) {
			h := newAutoHarness(t)
			_, err := create(h, tc.policyType, tc.config)
			message := tc.message
			if message == "" {
				kind, id, _ := models.ParseRequesterCheckValue(tc.config.Rules[0].Conditions[0].Values[0])
				message = "Rule 'r' checks for user '" + id + "', who isn't a member of the policy's project"
				if kind == models.ApproverTypeGroup {
					message = "Rule 'r' checks for group '" + id + "', which isn't a member of the policy's project"
				}
			}
			requireError(t, err, 400, message)
			require.Zero(t, h.policyCount(t))
		})
	}
}

func TestAutoApprovalCatalogAndOptions(t *testing.T) {
	h := newHarness(t)
	scope := service.ScopeInput{Scope: models.PolicyScopeProject, ScopeID: h.projectID}

	catalog, err := h.svc.GetAutoApprovalCatalog(t.Context(), h.admin, fakeType, scope)
	require.NoError(t, err)
	require.Equal(t, h.projectID, catalog.ProjectID)
	_, err = h.svc.GetAutoApprovalCatalog(t.Context(), h.outsider, fakeType, scope)
	requireError(t, err, 403, "User has insufficient privileges")
	_, err = h.svc.GetAutoApprovalCatalog(t.Context(), h.admin, "unknown-type", scope)
	require.Error(t, err)

	err = h.svc.ListAutoApprovalOptions(t.Context(), h.outsider, fakeType, scope)
	requireError(t, err, 403, "User has insufficient privileges")
	err = h.svc.ListAutoApprovalOptions(t.Context(), h.admin, fakeType, scope)
	requireError(t, err, 501, "Auto-approval options from App Connections are not available yet")
}
