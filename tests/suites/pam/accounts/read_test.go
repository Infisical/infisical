package accounts_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamAccount_Get(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should return the connection details and leave the password out", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)

		// Action
		got := getAccount(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equal(t, map[string]any{
			"host": e.target.Host, "port": float64(e.target.Port), "database": e.target.Database,
			"sslEnabled": false, "sslRejectUnauthorized": false,
		}, got.ConnectionDetails)
		require.Equal(t, map[string]any{"authMethod": "password", "username": acct.Username}, got.Credentials)
	})

	t.Run("should let a connector read the account", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		connector := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleConnector)

		// Action
		got := getAccount(t, connector, acct.ID)

		// Assert
		require.Equal(t, acct.Name, got.Name)
	})

	t.Run("should refuse a pam member without access to the account", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		m := pamMember(t, e.tn)

		// Action
		res, err := m.API.GetPamAccountWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You are not a member of this pam-account.", res)
	})

	t.Run("should answer not found for an account in another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.GetPamAccountWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Account with ID '%s' not found", acct.ID), res)
	})
}

func listNames(t *testing.T, p *harness.Principal, params *api.ListPamAccountsParams) []string {
	t.Helper()
	res, err := p.API.ListPamAccountsWithResponse(t.Context(), params)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing accounts returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	names := []string{}
	for _, a := range res.JSON200.Accounts {
		names = append(names, a.Name)
	}
	return names
}

func TestPamAccount_List(t *testing.T) {
	t.Parallel()

	t.Run("should list only the folder asked for when filtered by folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		inFolder := e.account(t)
		other := pam.NewFolder(t, e.tn)
		pam.NewAccount(t, e.tn, e.target, other, e.tmpl)

		// Action
		names := listNames(t, e.tn.Admin, &api.ListPamAccountsParams{FolderId: &e.folder.ID})

		// Assert
		require.Equal(t, []string{inFolder.Name}, names)
	})

	t.Run("should list only the template asked for when filtered by template", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		e.account(t)
		tmpl := pam.NewTemplate(t, e.tn, e.gw)
		onTemplate := pam.NewAccount(t, e.tn, e.target, e.folder, tmpl)

		// Action
		names := listNames(t, e.tn.Admin, &api.ListPamAccountsParams{TemplateId: &tmpl.ID})

		// Assert
		require.Equal(t, []string{onTemplate.Name}, names)
	})

	t.Run("should list only matching names when searched", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		e.account(t)
		match := createNamed(t, e, "reporting-"+uuid.NewString()[:8])
		search := "REPORTING"

		// Action
		names := listNames(t, e.tn.Admin, &api.ListPamAccountsParams{Search: &search})

		// Assert
		require.Equal(t, []string{match}, names)
	})

	t.Run("should list nothing when filtered by another account type", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		postgres, mysql := api.ListPamAccountsParamsAccountTypePostgres, api.ListPamAccountsParamsAccountTypeMysql

		// Action
		names := listNames(t, e.tn.Admin, &api.ListPamAccountsParams{AccountType: &mysql})

		// Assert
		require.Empty(t, names)
		require.Equal(t, []string{acct.Name}, listNames(t, e.tn.Admin, &api.ListPamAccountsParams{AccountType: &postgres}))
	})

	t.Run("should list only accounts the caller may act on when filtered by action", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		audited, connected := e.account(t), e.account(t)
		u := accountMember(t, e.tn, audited.ID, api.AddPamAccountUserMemberJSONBodyRoleAuditor)
		addAccountUser(t, e.tn, connected.ID, u, api.AddPamAccountUserMemberJSONBodyRoleConnector)
		launch := api.ListPamAccountsParamsFilterByActionLaunchSessions

		// Action
		names := listNames(t, u, &api.ListPamAccountsParams{FilterByAction: &launch})

		// Assert
		require.Equal(t, []string{connected.Name}, names)
	})

	t.Run("should list only the accounts a member was added to", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		shared := e.account(t)
		e.account(t)
		u := accountMember(t, e.tn, shared.ID, api.AddPamAccountUserMemberJSONBodyRoleConnector)

		// Action
		names := listNames(t, u, nil)

		// Assert
		require.Equal(t, []string{shared.Name}, names)
	})

	t.Run("should list nothing for a pam member without access", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		e.account(t)
		m := pamMember(t, e.tn)

		// Action
		names := listNames(t, m, nil)

		// Assert
		require.Empty(t, names)
	})

	t.Run("should refuse an organization member outside pam", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		e.account(t)
		outsider := e.tn.NewUser(t)

		// Action
		res, err := outsider.API.ListPamAccountsWithResponse(t.Context(), nil)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
		require.Contains(t, apierr.Message(res.Body), "You are not a member of this project")
	})
}

func createNamed(t *testing.T, e *pamEnv, name string) string {
	t.Helper()
	username, password := e.target.NewRole(t)
	pam.RequireStatus(t, http.StatusOK, createAccount(t, e.tn.Admin, e.body(name, username, password)))
	return name
}

func accessible(t *testing.T, p *harness.Principal, params *api.ListAccessiblePamAccountsParams) *api.ListAccessiblePamAccountsResponse {
	t.Helper()
	res, err := p.API.ListAccessiblePamAccountsWithResponse(t.Context(), params)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing accessible accounts returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}

func accessibleNames(res *api.ListAccessiblePamAccountsResponse) []string {
	names := []string{}
	for _, a := range res.JSON200.Accounts {
		names = append(names, a.Name)
	}
	return names
}

func TestPamAccount_ListAccessible(t *testing.T) {
	t.Parallel()

	t.Run("should page through the accounts in name order with the full count", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		a, b, c := createNamed(t, e, "a-"+uuid.NewString()[:8]), createNamed(t, e, "b-"+uuid.NewString()[:8]), createNamed(t, e, "c-"+uuid.NewString()[:8])
		limit, offset := float32(2), float32(2)

		// Action
		first := accessible(t, e.tn.Admin, &api.ListAccessiblePamAccountsParams{Limit: &limit})
		second := accessible(t, e.tn.Admin, &api.ListAccessiblePamAccountsParams{Limit: &limit, Offset: &offset})

		// Assert
		require.Equal(t, []string{a, b}, accessibleNames(first))
		require.Equal(t, []string{c}, accessibleNames(second))
		require.EqualValues(t, 3, first.JSON200.TotalCount)
	})

	t.Run("should count only matches when searched", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		e.account(t)
		match := createNamed(t, e, "warehouse-"+uuid.NewString()[:8])
		search := "warehouse"

		// Action
		res := accessible(t, e.tn.Admin, &api.ListAccessiblePamAccountsParams{Search: &search})

		// Assert
		require.Equal(t, []string{match}, accessibleNames(res))
		require.EqualValues(t, 1, res.JSON200.TotalCount)
	})

	t.Run("should list only the folder asked for when filtered by folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		inFolder := e.account(t)
		pam.NewAccount(t, e.tn, e.target, pam.NewFolder(t, e.tn), e.tmpl)

		// Action
		res := accessible(t, e.tn.Admin, &api.ListAccessiblePamAccountsParams{FolderId: &e.folder.ID})

		// Assert
		require.Equal(t, []string{inFolder.Name}, accessibleNames(res))
	})

	t.Run("should mark a connector able to launch and an auditor not", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		audited, connected := e.account(t), e.account(t)
		u := accountMember(t, e.tn, audited.ID, api.AddPamAccountUserMemberJSONBodyRoleAuditor)
		addAccountUser(t, e.tn, connected.ID, u, api.AddPamAccountUserMemberJSONBodyRoleConnector)

		// Action
		res := accessible(t, u, nil)

		// Assert
		canLaunch := map[string]bool{}
		for _, a := range res.JSON200.Accounts {
			canLaunch[a.Name] = a.CanLaunch
		}
		require.Equal(t, map[string]bool{audited.Name: false, connected.Name: true}, canLaunch)
	})

	t.Run("should refuse a page size over 100", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		limit := float32(101)

		// Action
		res, err := e.tn.Admin.API.ListAccessiblePamAccountsWithResponse(t.Context(), &api.ListAccessiblePamAccountsParams{Limit: &limit})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Contains(t, string(res.Body), `"path":["limit"]`)
	})

	t.Run("should list nothing for a pam member without access", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		e.account(t)
		m := pamMember(t, e.tn)

		// Action
		res := accessible(t, m, nil)

		// Assert
		require.Empty(t, res.JSON200.Accounts)
		require.EqualValues(t, 0, res.JSON200.TotalCount)
	})
}

func TestPamAccount_Permissions(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should give an admin every action and the membership roster", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)

		// Action
		res, err := e.tn.Admin.API.GetPamAccountPermissionsWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Contains(t, fmt.Sprint(res.JSON200.Data.Permissions), "view-credentials")
		require.NotEmpty(t, res.JSON200.Data.Memberships)
	})

	t.Run("should give a connector its actions and no roster", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		connector := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleConnector)

		// Action
		res, err := connector.API.GetPamAccountPermissionsWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, "[[read-folder,read-accounts,launch-sessions pam-resource]]", fmt.Sprint(res.JSON200.Data.Permissions))
		require.Empty(t, res.JSON200.Data.Memberships)
	})

	t.Run("should refuse a pam member without access", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		m := pamMember(t, e.tn)

		// Action
		res, err := m.API.GetPamAccountPermissionsWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You are not allowed to read-accounts on pam-resource", res)
	})

	t.Run("should answer not found for an account in another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.GetPamAccountPermissionsWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Account with ID '%s' not found", acct.ID), res)
	})
}

func TestPamAccount_Dependencies(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list none for an account no discovery scan found", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)

		// Action
		res, err := e.tn.Admin.API.ListPamAccountDependenciesWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, res.JSON200.Dependencies)
	})

	t.Run("should refuse a pam member without access", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		m := pamMember(t, e.tn)

		// Action
		res, err := m.API.ListPamAccountDependenciesWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You are not a member of this pam-account.", res)
	})

	t.Run("should answer not found for an account in another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.ListPamAccountDependenciesWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Account with ID '%s' not found", acct.ID), res)
	})
}
