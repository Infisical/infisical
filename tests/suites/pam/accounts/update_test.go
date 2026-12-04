package accounts_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamAccount_Update(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse and keep the stored password when the new one does not log in", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := onlineEnv(t)
		acct := e.account(t)

		// Action
		res := updateAccount(t, e.tn.Admin, acct.ID, map[string]any{"credentials": passwordCredentials(acct.Username, "wrong")})

		// Assert
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Contains(t, apierr.Message(res.Body), fmt.Sprintf("password authentication failed for user %q", acct.Username))
		require.Equal(t, acct.Password, revealedPassword(t, e.tn.Admin, acct.ID))
	})

	t.Run("should save a description change", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)

		// Action
		res := updateAccount(t, e.tn.Admin, acct.ID, map[string]any{"description": "primary reporting role"})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, "primary reporting role", *getAccount(t, e.tn.Admin, acct.ID).Description)
	})

	t.Run("should save a new password without a test when the gateway is offline", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)

		// Action
		res := updateAccount(t, e.tn.Admin, acct.ID, map[string]any{"credentials": passwordCredentials(acct.Username, "never-checked")})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, "never-checked", revealedPassword(t, e.tn.Admin, acct.ID))
	})

	t.Run("should refuse and keep the name when it is taken in the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		first, second := e.account(t), e.account(t)

		// Action
		res := updateAccount(t, e.tn.Admin, second.ID, map[string]any{"name": first.Name})

		// Assert
		pam.RequireRefused(t, http.StatusBadRequest, fmt.Sprintf("An account named %q already exists in this folder", first.Name), res)
		require.Equal(t, second.Name, getAccount(t, e.tn.Admin, second.ID).Name)
	})

	t.Run("should refuse and keep the folder when the new one belongs to another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		foreign := pam.NewFolder(t, h.NewTenant(t))

		// Action
		res := updateAccount(t, e.tn.Admin, acct.ID, map[string]any{"folderId": foreign.ID})

		// Assert
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Folder with ID '%s' not found", foreign.ID), res)
		require.Equal(t, e.folder.ID, getAccount(t, e.tn.Admin, acct.ID).FolderID)
	})

	t.Run("should refuse and keep the template when the new one is for another account type", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		mysql := mysqlTemplate(t, e)

		// Action
		res := updateAccount(t, e.tn.Admin, acct.ID, map[string]any{"templateId": mysql.ID})

		// Assert
		pam.RequireRefused(t, http.StatusBadRequest, fmt.Sprintf("Template '%s' is for type 'mysql', not 'postgres'", mysql.ID), res)
		require.Equal(t, e.tmpl.ID, getAccount(t, e.tn.Admin, acct.ID).TemplateID)
	})

	t.Run("should refuse and keep the account when it is in another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		other := h.NewTenant(t)

		// Action
		res := updateAccount(t, other.Admin, acct.ID, map[string]any{"description": "taken over"})

		// Assert
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Account with ID '%s' not found", acct.ID), res)
		require.Nil(t, getAccount(t, e.tn.Admin, acct.ID).Description)
	})

	t.Run("should refuse and keep the account when the caller can only connect", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		connector := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleConnector)

		// Action
		res := updateAccount(t, connector, acct.ID, map[string]any{"description": "changed"})

		// Assert
		pam.RequireRefused(t, http.StatusForbidden, "You are not allowed to edit-accounts on pam-resource", res)
		require.Nil(t, getAccount(t, e.tn.Admin, acct.ID).Description)
	})

	t.Run("should refuse and keep the account when the caller has no access to it", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		m := pamMember(t, e.tn)

		// Action
		res := updateAccount(t, m, acct.ID, map[string]any{"description": "changed"})

		// Assert
		pam.RequireRefused(t, http.StatusForbidden, "You are not a member of this pam-account.", res)
		require.Nil(t, getAccount(t, e.tn.Admin, acct.ID).Description)
	})
}
