package webaccess_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamWebAccessTicket_Issue(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should issue a ticket bound to the user when the folder's connector asks", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newOfflineAccount(t, tn)
		connector := pamUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)

		// Action
		res := requestTicket(t, connector.API, acct, api.PamSessionWebAccessTicketJSONRequestBody{})

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		userID, code, found := strings.Cut(res.JSON200.Ticket, ":")
		require.True(t, found, res.JSON200.Ticket)
		require.Equal(t, connector.ID.String(), userID)
		require.NotEmpty(t, code)
		require.Empty(t, listSessionIDs(t, tn.Admin.API))
	})
}

func TestPamWebAccessTicket_Refusals(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a machine identity with 403 before the handler and open no session", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newOfflineAccount(t, tn)
		mi := tn.NewMachineIdentity(t)
		member, err := tn.Admin.API.AddPamProductIdentityMemberWithResponse(t.Context(), mi.ID,
			api.AddPamProductIdentityMemberJSONRequestBody{Role: "member"})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, member.StatusCode(), member.Body)
		connector, err := tn.Admin.API.AddPamFolderIdentityMemberWithResponse(t.Context(), acct.Folder.ID, mi.ID,
			api.AddPamFolderIdentityMemberJSONRequestBody{Role: "connector"})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, connector.StatusCode(), connector.Body)

		// Action
		res := requestTicket(t, mi.API, acct, api.PamSessionWebAccessTicketJSONRequestBody{})

		// Assert
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Equal(t, "You are not allowed to access this resource", apierr.Message(res.Body))
		require.Empty(t, listSessionIDs(t, tn.Admin.API))
	})

	t.Run("should refuse with 403 and open no session for the folder's auditor, who may view sessions but not launch them", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newOfflineAccount(t, tn)
		auditor := pamUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAuditor)

		// Action
		res := requestTicket(t, auditor.API, acct, api.PamSessionWebAccessTicketJSONRequestBody{})

		// Assert
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Empty(t, listSessionIDs(t, tn.Admin.API))
	})

	t.Run("should refuse with 403 and open no session for a product member with no membership on the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newOfflineAccount(t, tn)
		outsider := pamUser(t, tn, acct.Folder, "")

		// Action
		res := requestTicket(t, outsider.API, acct, api.PamSessionWebAccessTicketJSONRequestBody{})

		// Assert
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Empty(t, listSessionIDs(t, tn.Admin.API))
	})

	t.Run("should answer 404 and open no session when the account belongs to another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		acct := newOfflineAccount(t, tn)

		// Action
		res := requestTicket(t, other.Admin.API, acct, api.PamSessionWebAccessTicketJSONRequestBody{})

		// Assert
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "Account with ID '"+acct.ID.String()+"' not found", apierr.Message(res.Body))
		require.Empty(t, listSessionIDs(t, tn.Admin.API))
		require.Empty(t, listSessionIDs(t, other.Admin.API))
	})

	t.Run("should refuse with 400 when the template requires a reason and none is given", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newOfflineAccount(t, tn, pam.WithPolicies(map[string]any{"require-reason": true}))
		blank := "   "

		// Action
		res := requestTicket(t, tn.Admin.API, acct, api.PamSessionWebAccessTicketJSONRequestBody{Reason: &blank})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "A reason is required to access this account", apierr.Message(res.Body))
		require.Empty(t, listSessionIDs(t, tn.Admin.API))
	})

	t.Run("should challenge for MFA when the template requires MFA and no MFA session is given", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newOfflineAccount(t, tn, pam.WithPolicies(map[string]any{"require-mfa": true}))

		// Action
		res := requestTicket(t, tn.Admin.API, acct, api.PamSessionWebAccessTicketJSONRequestBody{})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		body := apierr.Public(t, res.Body)
		require.Equal(t, "SESSION_MFA_REQUIRED", body["error"])
		require.Equal(t, "MFA verification required to access this account", body["message"])
		require.Empty(t, listSessionIDs(t, tn.Admin.API))
	})

	t.Run("should refuse with 400 when the MFA session id was never issued", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		acct := newOfflineAccount(t, tn, pam.WithPolicies(map[string]any{"require-mfa": true}))
		mfaSessionID := uuid.NewString()

		// Action
		res := requestTicket(t, tn.Admin.API, acct, api.PamSessionWebAccessTicketJSONRequestBody{MfaSessionId: &mfaSessionID})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "MFA session not found or expired", apierr.Message(res.Body))
		require.Empty(t, listSessionIDs(t, tn.Admin.API))
	})
}
