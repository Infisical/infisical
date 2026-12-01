package webaccess_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/coder/websocket"
	"github.com/stretchr/testify/require"
)

const (
	accessRevokedReason   = "Your access to this account is no longer active"
	approvalRevokedReason = "Your approved access is no longer active"
)

// requireEndedBeforeSession requires the socket to announce the end and close without a status, having created no session.
func requireEndedBeforeSession(t *testing.T, tn *harness.Tenant, conn *websocket.Conn, reason string) {
	t.Helper()
	end := readUntil(t, conn, "session_end", 10*time.Second)
	require.Equal(t, reason, end.Reason)
	ce := closeFrame(t, conn, 10*time.Second)
	require.Equal(t, websocket.StatusNoStatusRcvd, ce.Code)
	require.Empty(t, listSessionIDs(t, tn.Admin.API))
}

func TestPamWebAccess_RevokedBeforeConnect(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should end the socket as access revoked and open no session when the folder role is removed after the ticket", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newOfflineAccount(t, tn)
		connector := pamUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		issued := ticket(t, connector.API, acct)
		removed, err := tn.Admin.API.RemovePamFolderUserMemberWithResponse(t.Context(), acct.Folder.ID, connector.ID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, removed.StatusCode(), removed.Body)

		// Action
		conn := dial(t, tn, acct.ID, issued)

		// Assert
		requireEndedBeforeSession(t, tn, conn, accessRevokedReason)
	})

	t.Run("should end the socket as approval revoked and open no session when the grant is revoked after the ticket", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newOfflineAccount(t, tn, pam.WithPolicies(map[string]any{"requires-approval": true}))
		connector := pamUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		approver := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)
		pam.SetApprovers(t, tn, acct.Folder, []*harness.Principal{approver})
		requestID := pam.RequestAccess(t, connector, acct, "investigating an incident")
		pam.Approve(t, approver, requestID)
		grantID := pam.GrantFor(t, tn, acct.Folder, requestID)
		issued := ticket(t, connector.API, acct)
		revoked, err := tn.Admin.API.RevokePamAccessApprovalGrantWithResponse(t.Context(), grantID, api.RevokePamAccessApprovalGrantJSONRequestBody{})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, revoked.StatusCode(), revoked.Body)

		// Action
		conn := dial(t, tn, acct.ID, issued)

		// Assert
		requireEndedBeforeSession(t, tn, conn, approvalRevokedReason)
	})

	t.Run("should end the socket and open no session when the user leaves the organization after the ticket", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newOfflineAccount(t, tn)
		connector := pamUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		issued := ticket(t, connector.API, acct)
		m := fixture.MembershipOf(t, tn, connector.Email)
		removed, err := tn.Admin.API.DeleteOrgMembershipWithResponse(t.Context(), tn.OrgID.String(), m.ID.String())
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, removed.StatusCode(), removed.Body)

		// Action
		conn := dial(t, tn, acct.ID, issued)

		// Assert
		requireEndedBeforeSession(t, tn, conn, accessRevokedReason)
	})
}
