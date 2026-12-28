package discovery_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamDiscovery_Scan(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should stage a role created on the target as a discovered PostgreSQL account and record no dependencies", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, true)
		role, _ := e.target.NewRole(t)
		src := e.newSource(t)

		// Action
		got := e.scan(t, src.ID)

		// Assert
		require.Equalf(t, "completed", got.Status, "run error: %v", got.ErrorMessage)
		require.Empty(t, got.machineErrors(t))
		require.Nil(t, got.DependencyCount)
		found, ok := e.stagedRole(t, src.ID, role)
		require.Truef(t, ok, "role %s was not staged", role)
		require.Equal(t, "postgres", found.AccountType)
	})

	t.Run("should drop a staged role from the discovered accounts when a later scan no longer finds it", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, true)
		role, _ := e.target.NewRole(t)
		src := e.newSource(t)
		e.scan(t, src.ID)
		_, ok := e.stagedRole(t, src.ID, role)
		require.True(t, ok)
		e.target.DropRole(t, role)

		// Action
		got := e.scan(t, src.ID)

		// Assert
		require.Equal(t, "completed", got.Status)
		_, ok = e.stagedRole(t, src.ID, role)
		require.False(t, ok)
	})

	t.Run("should record a failed run with a reason when the source's gateway has never connected", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)

		// Action
		got := e.scan(t, src.ID)

		// Assert
		require.Equal(t, "failed", got.Status)
		require.NotNil(t, got.ErrorMessage)
		require.NotEmpty(t, *got.ErrorMessage)
		require.Empty(t, staged(t, e.tn.Admin, src.ID))
		s := getSource(t, e.tn.Admin, src.ID).JSON200.Source
		require.EqualValues(t, "failed", *s.LastRunStatus)
		require.Equal(t, got.ErrorMessage, s.LastRunError)
	})

	t.Run("should record a failed run naming no reachable transport when the source's gateway is offline and another gateway is connected", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		pam.NewConnectedGateway(t, e.tn)
		src := e.newSource(t)

		// Action
		got := e.scan(t, src.ID)

		// Assert
		require.Equal(t, "failed", got.Status)
		require.NotNil(t, got.ErrorMessage)
		require.Equal(t, unreachableGatewayMessage, *got.ErrorMessage)
		require.Empty(t, staged(t, e.tn.Admin, src.ID))
	})

	t.Run("should refuse a scan of a source another tenant owns and record no run", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.ScanPostgresPamDiscoverySourceWithResponse(t.Context(), src.ID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, notFoundMessage(src.ID), apierr.Message(res.Body))
		require.Empty(t, listRuns(t, e.tn.Admin, src.ID))
	})

	t.Run("should refuse a scan by a PAM member who is not an admin and record no run", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		member := newPamMember(t, e.tn)

		// Action
		res, err := member.API.ScanPostgresPamDiscoverySourceWithResponse(t.Context(), src.ID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, adminRequiredMessage, apierr.Message(res.Body))
		require.Empty(t, listRuns(t, e.tn.Admin, src.ID))
	})

	t.Run("should say the gateway could not be reached when the organization has never connected a gateway", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)

		// Action
		got := e.scan(t, src.ID)

		// Assert
		require.Equal(t, "failed", got.Status)
		require.NotNil(t, got.ErrorMessage)
		require.Equal(t, "The gateway could not be reached", *got.ErrorMessage)
	})

	t.Run("should record an authentication failure for the instance when the credential account's password is wrong", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, true)
		src := e.newSource(t)
		e.target.SetPassword(t, e.cred.Username, "not-the-stored-password")

		// Action
		got := e.scan(t, src.ID)

		// Assert
		require.Equal(t, []machineError{{Machine: e.machine(), Error: "Authentication failed for the credential account"}}, got.machineErrors(t))
	})
}

const unreachableGatewayMessage = "Gateway does not have a reachable transport configured"

func TestPamDiscovery_Runs(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a PAM member who is not an admin when they list a source's runs", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		member := newPamMember(t, e.tn)

		// Action
		res, err := member.API.ListPamDiscoveryRunsWithResponse(t.Context(), src.ID, nil)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, adminRequiredMessage, apierr.Message(res.Body))
	})

	t.Run("should not list the runs of a source another tenant owns", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.ListPamDiscoveryRunsWithResponse(t.Context(), src.ID, nil)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, notFoundMessage(src.ID), apierr.Message(res.Body))
	})
}
