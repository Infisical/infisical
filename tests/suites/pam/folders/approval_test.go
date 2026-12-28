package folders_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

type approvalConfig = struct {
	approvers  []uuid.UUID
	breakGlass []uuid.UUID
	emails     bool
}

// readApprovalConfig is the folder's approval configuration, as the given folder admin reads it.
func readApprovalConfig(t *testing.T, as *harness.Principal, folder pam.Folder) approvalConfig {
	t.Helper()
	res, err := as.API.GetPamFolderApprovalConfigurationWithResponse(t.Context(), folder.ID)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	out := approvalConfig{emails: res.JSON200.EmailApproversOnRequest}
	for _, s := range res.JSON200.Steps {
		for _, a := range s.Approvers {
			out.approvers = append(out.approvers, a.Id)
		}
	}
	for _, b := range res.JSON200.BreakGlassUsers {
		out.breakGlass = append(out.breakGlass, b.Id)
	}
	return out
}

func userApprovers(ids ...uuid.UUID) []map[string]any {
	out := []map[string]any{}
	for _, id := range ids {
		out = append(out, map[string]any{"type": "user", "id": id})
	}
	return out
}

func putApprovalConfig(t *testing.T, as *harness.Principal, folder pam.Folder, body map[string]any) *api.UpdatePamFolderApprovalConfigurationResponse {
	t.Helper()
	res, err := as.API.UpdatePamFolderApprovalConfigurationWithBodyWithResponse(t.Context(), folder.ID, "application/json", pam.JSONBody(t, body))
	require.NoError(t, err)
	return res
}

func TestPamFolderApprovalConfiguration_Update(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should start with no approvers and approver emails on", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)

		// Action
		got := readApprovalConfig(t, tn.Admin, folder)

		// Assert
		require.Equal(t, approvalConfig{emails: true}, got)
	})

	t.Run("should store folder members as approvers and break-glass users", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		approver := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, approver, roleAuditor)

		// Action
		res := putApprovalConfig(t, tn.Admin, folder, map[string]any{
			"steps":                   []map[string]any{{"approvers": userApprovers(approver.ID)}},
			"breakGlassUsers":         userApprovers(tn.Admin.ID),
			"emailApproversOnRequest": false,
		})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.NotNil(t, res.JSON200.PolicyId)
		require.Equal(t, approvalConfig{approvers: []uuid.UUID{approver.ID}, breakGlass: []uuid.UUID{tn.Admin.ID}},
			readApprovalConfig(t, tn.Admin, folder))
	})

	t.Run("should keep break-glass users when a later update leaves them out", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		approver := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, approver, roleAuditor)
		pam.RequireStatus(t, http.StatusOK, putApprovalConfig(t, tn.Admin, folder, map[string]any{
			"steps":           []map[string]any{{"approvers": userApprovers(approver.ID)}},
			"breakGlassUsers": userApprovers(tn.Admin.ID),
		}))

		// Action
		res := putApprovalConfig(t, tn.Admin, folder, map[string]any{
			"steps": []map[string]any{{"approvers": userApprovers(tn.Admin.ID)}},
		})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, approvalConfig{approvers: []uuid.UUID{tn.Admin.ID}, breakGlass: []uuid.UUID{tn.Admin.ID}, emails: true},
			readApprovalConfig(t, tn.Admin, folder))
	})

	t.Run("should refuse an approver who is not a folder member and keep the configuration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		outsider := newPamUser(t, tn, productMember)

		// Action
		res := putApprovalConfig(t, tn.Admin, folder, map[string]any{
			"steps": []map[string]any{{"approvers": userApprovers(outsider.ID)}},
		})

		// Assert
		pam.RequireRefused(t, http.StatusBadRequest, "Approvers must be members of the folder", res)
		require.Equal(t, approvalConfig{emails: true}, readApprovalConfig(t, tn.Admin, folder))
	})

	t.Run("should refuse more than one approval step and keep the configuration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)

		// Action
		res := putApprovalConfig(t, tn.Admin, folder, map[string]any{
			"steps": []map[string]any{
				{"approvers": userApprovers(tn.Admin.ID)},
				{"approvers": userApprovers(tn.Admin.ID)},
			},
		})

		// Assert
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Equal(t, approvalConfig{emails: true}, readApprovalConfig(t, tn.Admin, folder))
	})

	t.Run("should refuse break-glass users on a folder with no approvers or rules and keep the configuration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)

		// Action
		res := putApprovalConfig(t, tn.Admin, folder, map[string]any{
			"steps":           []map[string]any{},
			"breakGlassUsers": userApprovers(tn.Admin.ID),
		})

		// Assert
		pam.RequireRefused(t, http.StatusBadRequest,
			"Break-glass users can only be configured on a folder that has approvers or auto-approval rules", res)
		require.Equal(t, approvalConfig{emails: true}, readApprovalConfig(t, tn.Admin, folder))
	})

	t.Run("should refuse an auditor and keep the configuration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		auditor := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, auditor, roleAuditor)

		// Action
		res := putApprovalConfig(t, auditor, folder, map[string]any{
			"steps": []map[string]any{{"approvers": userApprovers(auditor.ID)}},
		})

		// Assert
		pam.RequireRefused(t, http.StatusForbidden, "You are not authorized to manage this folder's approval configuration", res)
		require.Equal(t, approvalConfig{emails: true}, readApprovalConfig(t, tn.Admin, folder))
	})

	t.Run("should not find another organization's folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		other := h.NewTenant(t)
		folder := pam.NewFolder(t, other)
		tn := h.NewTenant(t)

		// Action
		res := putApprovalConfig(t, tn.Admin, folder, map[string]any{"steps": []map[string]any{}, "emailApproversOnRequest": false})

		// Assert
		pam.RequireRefused(t, http.StatusNotFound, "Folder not found", res)
		require.Equal(t, approvalConfig{emails: true}, readApprovalConfig(t, other.Admin, folder))
	})
}

func TestPamFolderApprovalConfiguration_Get(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should let an auditor read the configuration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		auditor := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, auditor, roleAuditor)
		pam.RequireStatus(t, http.StatusOK, putApprovalConfig(t, tn.Admin, folder, map[string]any{
			"steps": []map[string]any{{"approvers": userApprovers(tn.Admin.ID)}},
		}))

		// Action
		got := readApprovalConfig(t, auditor, folder)

		// Assert
		require.Equal(t, approvalConfig{approvers: []uuid.UUID{tn.Admin.ID}, emails: true}, got)
	})

	t.Run("should refuse a connector", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		connector := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, connector, roleConnector)

		// Action
		res, err := connector.API.GetPamFolderApprovalConfigurationWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You are not authorized to view this folder's approval configuration", res)
	})

	t.Run("should not find another organization's folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		other := h.NewTenant(t)
		folder := pam.NewFolder(t, other)
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.GetPamFolderApprovalConfigurationWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, "Folder not found", res)
	})
}
