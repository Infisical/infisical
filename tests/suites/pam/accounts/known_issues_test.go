package accounts_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func TestPamAccount_KnownIssues(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse the ssh ca routes and never hand out two different keys for a postgresql account", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)

		// Action
		create, err := e.tn.Admin.API.GetOrCreatePamSshCaWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		again, err := e.tn.Admin.API.GetOrCreatePamSshCaWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		key, err := e.tn.Admin.API.GetPamSshCaPublicKeyWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		script, err := e.tn.Admin.API.GetPamSshCaSetupScriptWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)

		// Assert
		require.Equal(t, create.JSON200, again.JSON200, "each call wrote a new CA key")
		for _, res := range []api.Responder{create, again, key, script} {
			pam.RequireStatus(t, http.StatusBadRequest, res)
		}
	})

	t.Run("should refuse and create nothing when the port is out of range", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)

		// Action
		res := createAccount(t, e.tn.Admin, withConnection(e.body(accountName(), "r", "p"), "port", 70000))

		// Assert
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Contains(t, string(res.Body), `"path":["connectionDetails","port"]`)
		require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should answer not found and create nothing when the folder belongs to another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		other := h.NewTenant(t)
		foreign := pam.NewFolder(t, other)

		// Action
		res := createAccount(t, e.tn.Admin, pam.AccountBody(e.target, foreign, e.tmpl, accountName(), "r", "p"))

		// Assert
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Folder with ID '%s' not found", foreign.ID), res)
		require.Empty(t, accountNames(t, other.Admin, foreign))
	})
}
