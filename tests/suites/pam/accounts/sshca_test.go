package accounts_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/stretchr/testify/require"
)

func TestPamAccount_SshCa(t *testing.T) {
	t.Parallel()

	t.Run("should refuse a connector every ssh ca route", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		connector := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleConnector)

		// Action
		create, err := connector.API.GetOrCreatePamSshCaWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		key, err := connector.API.GetPamSshCaPublicKeyWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		script, err := connector.API.GetPamSshCaSetupScriptWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)

		// Assert
		for _, res := range []api.Responder{create, key, script} {
			pam.RequireRefused(t, http.StatusForbidden, "You are not allowed to edit-accounts on pam-resource", res)
		}
	})

	t.Run("should refuse the ssh ca routes for a postgresql account", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)

		// Action
		create, err := e.tn.Admin.API.GetOrCreatePamSshCaWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		key, err := e.tn.Admin.API.GetPamSshCaPublicKeyWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		script, err := e.tn.Admin.API.GetPamSshCaSetupScriptWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)

		// Assert
		for _, res := range []api.Responder{create, key, script} {
			pam.RequireRefused(t, http.StatusBadRequest, "SSH certificate authorities are only available for SSH accounts", res)
		}
	})
}
