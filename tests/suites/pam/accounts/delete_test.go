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

func TestPamAccount_Delete(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should remove the account from its folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)

		// Action
		res, err := e.tn.Admin.API.DeletePostgresPamAccountWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, acct.ID, res.JSON200.Account.Id)
		require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should answer not found when the account was already deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		first, err := e.tn.Admin.API.DeletePostgresPamAccountWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, first)

		// Action
		res, err := e.tn.Admin.API.DeletePostgresPamAccountWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Account with ID '%s' not found", acct.ID), res)
	})

	t.Run("should refuse and keep the account when it is in another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.DeletePostgresPamAccountWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Account with ID '%s' not found", acct.ID), res)
		require.Equal(t, []string{acct.Name}, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should refuse and keep the account when the caller can only audit it", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		auditor := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleAuditor)

		// Action
		res, err := auditor.API.DeletePostgresPamAccountWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You are not allowed to delete-accounts on pam-resource", res)
		require.Equal(t, []string{acct.Name}, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should let an account admin delete it", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		admin := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleAdmin)

		// Action
		res, err := admin.API.DeletePostgresPamAccountWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
	})
}
