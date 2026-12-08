package directgateway_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamDirectGateway_Connect(t *testing.T) {
	h := harness.From(t)

	t.Run("should reach a gateway that only listens for direct connections, with no relay", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)

		// Action
		gw := pam.NewDirectGateway(t, tn)

		// Assert
		res, err := tn.Admin.API.GetGatewayWithResponse(t.Context(), gw.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, gw.Address, *res.JSON200.DirectAddress)
		require.NotNil(t, res.JSON200.DirectHeartbeat)
		require.Nil(t, res.JSON200.RelayId)
		require.Nil(t, res.JSON200.Heartbeat)
	})
}

func TestPamDirectGateway_Account(t *testing.T) {
	h := harness.From(t)

	t.Run("should save an account whose password logs in through a direct gateway", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		e := newEnv(t, tn, pam.NewDirectGateway(t, tn))
		username, password := e.target.NewRole(t)
		name := accountName()

		// Action
		res := e.createAccount(t, name, username, password)

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []string{name}, e.accountNames(t))
	})

	t.Run("should refuse and create nothing when the password is wrong through a direct gateway", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		e := newEnv(t, tn, pam.NewDirectGateway(t, tn))
		username, password := e.target.NewRole(t)

		// Action
		res := e.createAccount(t, accountName(), username, password+"-wrong")

		// Assert
		pam.RequireStatus(t, http.StatusBadRequest, res)
		msg := apierr.Message(res.Body)
		require.True(t, strings.HasPrefix(msg, "Connection test failed: "), msg)
		require.Contains(t, msg, fmt.Sprintf("password authentication failed for user %q", username))
		require.Empty(t, e.accountNames(t))
	})
}

func TestPamDirectGateway_Access(t *testing.T) {
	h := harness.From(t)

	t.Run("should hand a CLI that dials directly the gateway's address and no relay", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		e := newEnv(t, tn, pam.NewDirectGateway(t, tn))
		acct := e.account(t)

		// Action
		res := e.access(t, directCLI, acct)

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		body := res.JSON200
		require.Equal(t, e.gw.Address, *body.DirectAddress)
		require.Equal(t, e.gw.ID.String(), *body.GatewayId)
		pam.RequirePEMCertificate(t, body.GatewayClientCertificate)
		pam.RequirePEMCertificate(t, body.GatewayServerCertificateChain)
		require.Nil(t, body.RelayHost)
		require.Nil(t, body.RelayClientCertificate)
	})

	t.Run("should tell a CLI too old to dial directly to upgrade", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		e := newEnv(t, tn, pam.NewDirectGateway(t, tn))
		acct := e.account(t)

		// Action
		res := e.access(t, olderCLI, acct)

		// Assert
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Equal(t, "This gateway only supports direct connections. Upgrade the Infisical CLI to connect to it.", apierr.Message(res.Body))
	})
}

func TestPamDualGateway_Access(t *testing.T) {
	h := harness.From(t)

	t.Run("should hand a CLI that dials directly both the gateway's address and its relay", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		e := newEnv(t, tn, pam.NewDualGateway(t, tn))
		acct := e.account(t)

		// Action
		res := e.access(t, directCLI, acct)

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		body := res.JSON200
		require.Equal(t, e.gw.Address, *body.DirectAddress)
		require.NotEmpty(t, *body.RelayHost)
		pam.RequirePEMCertificate(t, body.RelayClientCertificate)
	})

	t.Run("should hand a CLI too old to dial directly the relay only", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		e := newEnv(t, tn, pam.NewDualGateway(t, tn))
		acct := e.account(t)

		// Action
		res := e.access(t, olderCLI, acct)

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		body := res.JSON200
		require.Nil(t, body.DirectAddress)
		require.NotEmpty(t, *body.RelayHost)
		pam.RequirePEMCertificate(t, body.RelayClientCertificate)
	})
}
