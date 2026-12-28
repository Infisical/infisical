package accounts_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

func TestPamAccount_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should save an account whose password logs in through the gateway", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := onlineEnv(t)
		username, password := e.target.NewRole(t)
		name := accountName()

		// Action
		res := createAccount(t, e.tn.Admin, e.body(name, username, password))

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, name, res.JSON200.Account.Name)
		require.Equal(t, "postgres", res.JSON200.Account.AccountType)
		require.Equal(t, password, revealedPassword(t, e.tn.Admin, res.JSON200.Account.Id))
	})

	t.Run("should refuse and create nothing when the password is wrong", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := onlineEnv(t)
		username, password := e.target.NewRole(t)

		// Action
		res := createAccount(t, e.tn.Admin, e.body(accountName(), username, password+"-wrong"))

		// Assert
		pam.RequireStatus(t, http.StatusBadRequest, res)
		msg := apierr.Message(res.Body)
		require.True(t, strings.HasPrefix(msg, "Connection test failed: "), msg)
		require.Contains(t, msg, fmt.Sprintf("password authentication failed for user %q", username))
		require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should save without a connection test when the gateway is offline", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		username, _ := e.target.NewRole(t)
		name := accountName()

		// Action
		res := createAccount(t, e.tn.Admin, e.body(name, username, "not-the-password"))

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []string{name}, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should refuse and keep the original when the name is taken in the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		original := e.account(t)

		// Action
		res := createAccount(t, e.tn.Admin, e.body(original.Name, "other_role", "other"))

		// Assert
		pam.RequireRefused(t, http.StatusBadRequest, fmt.Sprintf("An account named %q already exists in this folder", original.Name), res)
		require.Equal(t, []string{original.Name}, accountNames(t, e.tn.Admin, e.folder))
		require.Equal(t, original.Username, getAccount(t, e.tn.Admin, original.ID).Credentials["username"])
	})

	t.Run("should save the same name in two folders", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		original := e.account(t)
		other := pam.NewFolder(t, e.tn)

		// Action
		res := createAccount(t, e.tn.Admin, pam.AccountBody(e.target, other, e.tmpl, original.Name, "r", "p"))

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []string{original.Name}, accountNames(t, e.tn.Admin, other))
	})

	t.Run("should refuse and create nothing when the template is for another account type", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		mysql := mysqlTemplate(t, e)

		// Action
		res := createAccount(t, e.tn.Admin, pam.AccountBody(e.target, e.folder, mysql, accountName(), "r", "p"))

		// Assert
		pam.RequireRefused(t, http.StatusBadRequest, "Template type 'mysql' does not match account type 'postgres'", res)
		require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should refuse and create nothing when the template belongs to another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		other := h.NewTenant(t)
		foreign := pam.NewTemplate(t, other, pam.NewOfflineGateway(t, other))

		// Action
		res := createAccount(t, e.tn.Admin, pam.AccountBody(e.target, e.folder, foreign, accountName(), "r", "p"))

		// Assert
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Template with ID '%s' not found", foreign.ID), res)
		require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should refuse and create nothing when the gateway belongs to another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		other := h.NewTenant(t)
		body := e.body(accountName(), "r", "p")
		body["gatewayId"] = pam.NewOfflineGateway(t, other).ID

		// Action
		res := createAccount(t, e.tn.Admin, body)

		// Assert
		pam.RequireRefused(t, http.StatusNotFound, "Gateway not found in your organization", res)
		require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should refuse and create nothing when a connection detail is invalid", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name  string
			field string
			value any
		}{
			{"an empty host", "host", ""},
			{"an empty database", "database", "  "},
			{"a host over 255 characters", "host", strings.Repeat("h", 256)},
			{"a non-boolean ssl flag", "sslEnabled", "yes"},
		}
		for _, c := range cases {
			t.Run(c.name, func(t *testing.T) {
				t.Parallel()

				// Setup
				e := offlineEnv(t)

				// Action
				res := createAccount(t, e.tn.Admin, withConnection(e.body(accountName(), "r", "p"), c.field, c.value))

				// Assert
				pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
				require.Contains(t, string(res.Body), fmt.Sprintf(`"path":["connectionDetails",%q]`, c.field))
				require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
			})
		}
	})

	t.Run("should refuse and create nothing when the name is not a slug", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)

		// Action
		res := createAccount(t, e.tn.Admin, e.body("Not A Slug", "r", "p"))

		// Assert
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Contains(t, string(res.Body), `"path":["name"]`)
		require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
	})

	t.Run("should refuse a pam member without access to the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		m := pamMember(t, e.tn)

		// Action
		res := createAccount(t, m, e.body(accountName(), "r", "p"))

		// Assert
		pam.RequireRefused(t, http.StatusForbidden, "You are not a member of this pam-folder.", res)
		require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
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

func mysqlTemplate(t *testing.T, e *pamEnv) pam.Template {
	t.Helper()
	name := "template-" + id.Short()
	res, err := e.tn.Admin.API.CreatePamAccountTemplateWithBodyWithResponse(t.Context(), jsonType,
		pam.JSONBody(t, map[string]any{"name": name, "type": "mysql", "gatewayId": e.gw.ID}))
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating a mysql template returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return pam.Template{ID: res.JSON200.Template.Id, Name: name}
}
