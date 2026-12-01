package auditlogs_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamAuditLog_CredentialsView(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record the user who revealed an account's credentials without the password", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newAccount(t, tn, pam.NewOfflineGateway(t, tn))
		operator := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleOperator)

		// Action
		reveal(t, operator, acct)

		// Assert
		e := event(t, tn, "pam-account-credentials-view", "accountId", acct.ID.String())
		require.Equal(t, "user", e.ActorType)
		require.Equal(t, operator.ID.String(), e.Actor["userId"])
		require.Equal(t, acct.Name, e.Metadata["accountName"])
		require.Equal(t, acct.Folder.ID.String(), e.Metadata["folderId"])
		requireNoSecret(t, e, acct.Password)
	})

	t.Run("should record the machine identity that revealed an account's credentials without the password", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newAccount(t, tn, pam.NewOfflineGateway(t, tn))
		mi := tn.NewMachineIdentity(t)
		member, err := tn.Admin.API.AddPamProductIdentityMemberWithResponse(t.Context(), mi.ID,
			api.AddPamProductIdentityMemberJSONRequestBody{Role: "member"})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, member.StatusCode(), member.Body)
		operator, err := tn.Admin.API.AddPamFolderIdentityMemberWithResponse(t.Context(), acct.Folder.ID, mi.ID,
			api.AddPamFolderIdentityMemberJSONRequestBody{Role: "operator"})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, operator.StatusCode(), operator.Body)

		// Action
		reveal(t, mi, acct)

		// Assert
		e := event(t, tn, "pam-account-credentials-view", "accountId", acct.ID.String())
		require.Equal(t, "identity", e.ActorType)
		require.Equal(t, mi.ID.String(), e.Actor["identityId"])
		require.Equal(t, acct.Name, e.Metadata["accountName"])
		requireNoSecret(t, e, acct.Password)
	})
}

func TestPamAuditLog_Session(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record the user who launched a session and their reason without the session's keys", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)
		connector := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		reason := "INC-42 failover"

		// Action
		res, err := connector.API.PamAccountAccessWithResponse(t.Context(), api.PamAccountAccessJSONRequestBody{Path: acct.Path(), Reason: &reason})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		e := event(t, tn, "pam-account-access", "accountId", acct.ID.String())
		require.Equal(t, "user", e.ActorType)
		require.Equal(t, connector.ID.String(), e.Actor["userId"])
		require.Equal(t, acct.Name, e.Metadata["accountName"])
		require.Equal(t, reason, e.Metadata["reason"])
		requireNoSecret(t, e, acct.Password, *res.JSON200.RelayClientPrivateKey, *res.JSON200.GatewayClientPrivateKey)
	})

	t.Run("should record who terminated a session", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)
		launched, err := tn.Admin.API.PamAccountAccessWithResponse(t.Context(), api.PamAccountAccessJSONRequestBody{Path: acct.Path()})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, launched.StatusCode(), launched.Body)
		folderAdmin := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)

		// Action
		res, err := folderAdmin.API.TerminatePamSessionWithResponse(t.Context(), mustUUID(t, launched.JSON200.SessionId))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		e := event(t, tn, "pam-session-terminate", "sessionId", launched.JSON200.SessionId)
		require.Equal(t, "user", e.ActorType)
		require.Equal(t, folderAdmin.ID.String(), e.Actor["userId"])
		require.Equal(t, acct.Name, e.Metadata["accountName"])
		requireNoSecret(t, e, acct.Password)
	})
}

func TestPamAuditLog_AccessRequest(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	gated := func(t *testing.T, tn *harness.Tenant, policies map[string]any) pam.Account {
		t.Helper()
		return pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), pam.NewFolder(t, tn),
			pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn), pam.WithPolicies(policies)))
	}

	t.Run("should record the approver, the requester and the approved status when a request is approved", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := gated(t, tn, map[string]any{"requires-approval": true})
		requester := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		approver := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)
		pam.SetApprovers(t, tn, acct.Folder, []*harness.Principal{approver})
		requestID := pam.RequestAccess(t, requester, acct, "investigating an incident")

		// Action
		pam.Approve(t, approver, requestID)

		// Assert
		e := event(t, tn, "pam-access-request-review", "requestId", requestID.String())
		require.Equal(t, "user", e.ActorType)
		require.Equal(t, approver.ID.String(), e.Actor["userId"])
		require.Equal(t, "approved", e.Metadata["status"])
		require.Equal(t, requester.Email, e.Metadata["requesterEmail"])
		require.Equal(t, acct.ID.String(), e.Metadata["accountId"])
		requireNoSecret(t, e, acct.Password)
	})

	t.Run("should record the requester and their reason when they break glass", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := gated(t, tn, map[string]any{"requires-approval": true, "allow-break-glass": true})
		requester := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		approver := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)
		pam.SetApprovers(t, tn, acct.Folder, []*harness.Principal{approver}, requester)
		reason := "production outage, paging on-call"

		// Action
		res, err := requester.API.CreatePamAccessRequestWithBodyWithResponse(t.Context(), "application/json",
			jsonBody(t, map[string]any{"accountId": acct.ID, "duration": "1h", "reason": reason, "breakGlass": true}))

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "breaking glass returned %d: %s", res.StatusCode(), string(res.Body))
		e := event(t, tn, "pam-access-policy-bypassed", "requestId", res.JSON200.Request.Id.String())
		require.Equal(t, "user", e.ActorType)
		require.Equal(t, requester.ID.String(), e.Actor["userId"])
		require.Equal(t, requester.ID.String(), e.Metadata["granteeUserId"])
		require.Equal(t, reason, e.Metadata["bypassReason"])
		require.Equal(t, acct.ID.String(), e.Metadata["accountId"])
		requireNoSecret(t, e, acct.Password)
	})
}

func TestPamAuditLog_Rotation(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record a failed manual rotation without the password", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newAccount(t, tn, pam.NewOfflineGateway(t, tn))
		set, err := tn.Admin.API.SetPamAccountRotationAccountWithResponse(t.Context(), acct.ID,
			api.SetPamAccountRotationAccountJSONRequestBody{RotationAccountId: &acct.ID})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, set.StatusCode(), set.Body)

		// Action
		res, err := tn.Admin.API.RotatePamAccountCredentialsWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		e := event(t, tn, "pam-account-rotate-credentials", "accountId", acct.ID.String())
		require.Equal(t, "user", e.ActorType)
		require.Equal(t, tn.Admin.ID.String(), e.Actor["userId"])
		require.Equal(t, "failed", e.Metadata["rotationStatus"])
		require.Equal(t, true, e.Metadata["manual"])
		require.Equal(t, acct.ID.String(), e.Metadata["rotationAccountId"])
		requireNoSecret(t, e, acct.Password)
	})
}

func TestPamAuditLog_Membership(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record who added a folder member, the member and the role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		u := tn.NewUser(t)
		product, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
			Role: api.AddPamProductUserMembersJSONBodyRoleMember, UserIds: &[]uuid.UUID{u.ID},
		})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, product.StatusCode(), product.Body)

		// Action
		res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, u.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		e := event(t, tn, "pam-folder-member-add", "userId", u.ID.String())
		require.Equal(t, "user", e.ActorType)
		require.Equal(t, tn.Admin.ID.String(), e.Actor["userId"])
		require.Equal(t, folder.ID.String(), e.Metadata["folderId"])
		require.Equal(t, "connector", e.Metadata["role"])
	})
}
