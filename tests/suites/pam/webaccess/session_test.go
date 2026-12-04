package webaccess_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func TestPamWebAccess_Session(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should run a query on the target as the account's role through the gateway and record a web session for the user", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw, withoutOutputMasking)
		connector := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		conn := openSession(t, tn, connector, acct, api.PamSessionWebAccessTicketJSONRequestBody{})

		// Action
		res := query(t, conn, "SELECT current_user")

		// Assert
		require.Equal(t, []map[string]any{{"current_user": acct.Username}}, res.Rows)
		s := onlySession(t, tn, "active")
		require.Equal(t, "web", s.AccessMethod)
		require.Equal(t, acct.ID, *s.AccountID)
		require.Equal(t, gw.ID, *s.GatewayID)
		require.Equal(t, connector.ID, *s.UserID)
		require.Equal(t, connector.Email, s.ActorEmail)
		require.Nil(t, s.IdentityID)
	})

	t.Run("should end the socket with a terminated notice when the session is terminated", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw, withoutOutputMasking)
		conn := openSession(t, tn, tn.Admin, acct, api.PamSessionWebAccessTicketJSONRequestBody{})
		s := onlySession(t, tn, "active")

		// Action
		res, err := tn.Admin.API.TerminatePamSessionWithResponse(t.Context(), s.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		// Well under the 30 second keepalive, which would also end the socket but only on its next tick.
		end := readUntil(t, conn, "session_end", 5*time.Second)
		require.Equal(t, terminatedReason, end.Reason)
		closeFrame(t, conn, 10*time.Second)
		require.Equal(t, "terminated", pam.GetSession(t, tn.Admin.API, s.ID).Status)
	})

	t.Run("should end the socket with a terminated notice when the user's folder access is removed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw, withoutOutputMasking)
		connector := pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		conn := openSession(t, tn, connector, acct, api.PamSessionWebAccessTicketJSONRequestBody{})
		s := onlySession(t, tn, "active")

		// Action
		res, err := tn.Admin.API.RemovePamFolderUserMemberWithResponse(t.Context(), acct.Folder.ID, connector.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		end := readUntil(t, conn, "session_end", 5*time.Second)
		require.Equal(t, terminatedReason, end.Reason)
		closeFrame(t, conn, 10*time.Second)
		require.Equal(t, "terminated", pam.GetSession(t, tn.Admin.API, s.ID).Status)
	})
}

func TestPamWebAccess_Ticket(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should close a second connect with the same ticket with 4001 and open no second session", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		used := ticket(t, tn.Admin.API, acct)
		first := dial(t, tn, acct.ID, used)
		readUntil(t, first, "session_end", 30*time.Second)

		// Action
		second := dial(t, tn, acct.ID, used)

		// Assert
		ce := closeFrame(t, second, 10*time.Second)
		require.Equal(t, invalidTicketCode, ce.Code)
		require.Equal(t, invalidTicketReason, ce.Reason)
		require.Len(t, listSessionIDs(t, tn.Admin.API), 1)
	})

	for name, forge := range map[string]func(t *testing.T, tn *harness.Tenant, acct pam.Account) string{
		"has no user separator": func(*testing.T, *harness.Tenant, pam.Account) string { return "not-a-ticket" },
		"carries a code Infisical never issued": func(_ *testing.T, tn *harness.Tenant, _ pam.Account) string {
			return tn.Admin.ID.String() + ":0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
		},
		"names another user than the one it was issued to": func(t *testing.T, tn *harness.Tenant, acct pam.Account) string {
			_, code, _ := strings.Cut(ticket(t, tn.Admin.API, acct), ":")
			return pam.NewFolderUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector).ID.String() + ":" + code
		},
		"was issued for another account": func(t *testing.T, tn *harness.Tenant, acct pam.Account) string {
			return ticket(t, tn.Admin.API, newOfflineAccount(t, tn))
		},
	} {
		t.Run("should close with 4001 and open no session when the ticket "+name, func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			acct := newOfflineAccount(t, tn)
			forged := forge(t, tn, acct)

			// Action
			conn := dial(t, tn, acct.ID, forged)

			// Assert
			ce := closeFrame(t, conn, 10*time.Second)
			require.Equal(t, invalidTicketCode, ce.Code)
			require.Equal(t, invalidTicketReason, ce.Reason)
			require.Empty(t, listSessionIDs(t, tn.Admin.API))
		})
	}
}
