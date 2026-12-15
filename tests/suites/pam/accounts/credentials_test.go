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

func TestPamAccount_Credentials(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should reveal a password that logs in to the target", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)

		// Action
		password := revealedPassword(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equal(t, acct.Password, password)
		require.NoError(t, e.target.Login(t, acct.Username, password))
	})

	t.Run("should reveal the password to an operator", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		operator := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleOperator)

		// Action
		password := revealedPassword(t, operator, acct.ID)

		// Assert
		require.Equal(t, acct.Password, password)
	})

	t.Run("should reveal the password to a machine identity operator", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		mi := e.tn.NewMachineIdentity(t)
		addProductIdentity(t, e.tn, mi)
		res, err := e.tn.Admin.API.AddPamAccountIdentityMemberWithResponse(t.Context(), acct.ID, mi.ID,
			api.AddPamAccountIdentityMemberJSONRequestBody{Role: api.AddPamAccountIdentityMemberJSONBodyRoleOperator})
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)

		// Action
		password := revealedPassword(t, mi, acct.ID)

		// Assert
		require.Equal(t, acct.Password, password)
	})

	for _, role := range []api.AddPamAccountUserMemberJSONBodyRole{
		api.AddPamAccountUserMemberJSONBodyRoleConnector,
		api.AddPamAccountUserMemberJSONBodyRoleAuditor,
	} {
		t.Run(fmt.Sprintf("should refuse to reveal the password to an account %s", role), func(t *testing.T) {
			t.Parallel()

			// Setup
			e := offlineEnv(t)
			acct := e.account(t)
			u := accountMember(t, e.tn, acct.ID, role)

			// Action
			res := revealCredentials(t, u, acct.ID)

			// Assert
			pam.RequireRefused(t, http.StatusForbidden, "You are not allowed to view-credentials on pam-resource", res)
			require.NotContains(t, string(res.Body), acct.Password)
		})
	}

	t.Run("should refuse to reveal the password to a pam member without access", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		m := pamMember(t, e.tn)

		// Action
		res := revealCredentials(t, m, acct.ID)

		// Assert
		pam.RequireRefused(t, http.StatusForbidden, "You are not a member of this pam-account.", res)
		require.NotContains(t, string(res.Body), acct.Password)
	})

	t.Run("should answer not found for an account in another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		other := h.NewTenant(t)

		// Action
		res := revealCredentials(t, other.Admin, acct.ID)

		// Assert
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Account with ID '%s' not found", acct.ID), res)
	})
}
