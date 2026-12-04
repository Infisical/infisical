package accounts_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

const accountLimitReached = "Failed to create PAM account due to plan limit reached. Upgrade plan to add more PAM accounts."

// cappedEnv is an organization whose plan allows a single PAM account.
func cappedEnv(t *testing.T) *pamEnv {
	t.Helper()
	tn := harness.From(t).NewTenant(t, harness.WithPlan(license.Enterprise().With(license.MaxPAMAccounts, 1)))
	return newEnv(t, tn, pam.NewOfflineGateway(t, tn))
}

func TestPamAccount_PlanLimit(t *testing.T) {
	t.Parallel()

	t.Run("should refuse an account past the plan's PAM account cap and keep only the first", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := cappedEnv(t)
		first := e.account(t)
		username, password := e.target.NewRole(t)

		// Action
		res := createAccount(t, e.tn.Admin, e.body(accountName(), username, password))

		// Assert
		pam.RequireRefused(t, http.StatusBadRequest, accountLimitReached, res)
		require.Equal(t, []string{first.Name}, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should count accounts across folders toward the cap", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := cappedEnv(t)
		e.account(t)
		otherFolder := pam.NewFolder(t, e.tn)
		username, password := e.target.NewRole(t)

		// Action
		res := createAccount(t, e.tn.Admin, pam.AccountBody(e.target, otherFolder, e.tmpl, accountName(), username, password))

		// Assert
		pam.RequireRefused(t, http.StatusBadRequest, accountLimitReached, res)
		require.Empty(t, accountNames(t, e.tn.Admin, otherFolder))
	})

	t.Run("should let an account be created again once one is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := cappedEnv(t)
		first := e.account(t)
		deleted, err := e.tn.Admin.API.DeletePostgresPamAccountWithResponse(t.Context(), first.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, deleted.StatusCode(), "deleting: %s", apierr.Body(deleted.Body))
		username, password := e.target.NewRole(t)
		name := accountName()

		// Action
		res := createAccount(t, e.tn.Admin, e.body(name, username, password))

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []string{name}, accountNames(t, e.tn.Admin, e.folder))
	})
}
