package accounts_test

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamAccountMembers_Users(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list a user added to the account with its role", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		u := pamMember(t, e.tn)

		// Action
		res, err := e.tn.Admin.API.AddPamAccountUserMemberWithResponse(t.Context(), acct.ID, u.ID,
			api.AddPamAccountUserMemberJSONRequestBody{Role: api.AddPamAccountUserMemberJSONBodyRoleOperator})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []member{userMember(u, "operator")}, userMembers(t, e.tn.Admin, acct.ID))
		require.Equal(t, acct.Password, revealedPassword(t, u, acct.ID))
	})

	t.Run("should report an expiry an hour out when a member is added for 1h", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		u := pamMember(t, e.tn)
		expiry := "1h"

		// Action
		res, err := e.tn.Admin.API.AddPamAccountUserMemberWithResponse(t.Context(), acct.ID, u.ID,
			api.AddPamAccountUserMemberJSONRequestBody{Role: api.AddPamAccountUserMemberJSONBodyRoleConnector, Expiry: &expiry})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		list, err := e.tn.Admin.API.ListPamAccountMembersWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		require.Len(t, list.JSON200.Members, 1)
		require.NotNil(t, list.JSON200.Members[0].ExpiresAt)
		require.WithinDuration(t, res.JSON200.CreatedAt.Add(time.Hour), *list.JSON200.Members[0].ExpiresAt, time.Minute)
	})

	t.Run("should take away account access once a temporary membership expires and let the member be added again", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		u := pamMember(t, e.tn)
		res, err := e.tn.Admin.API.AddPamAccountUserMemberWithResponse(t.Context(), acct.ID, u.ID,
			api.AddPamAccountUserMemberJSONRequestBody{Role: api.AddPamAccountUserMemberJSONBodyRoleOperator, Expiry: new("1s")})
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		wait.Until(t, "the expired member to be refused the account", func() bool {
			got, err := u.API.GetPamAccountWithResponse(t.Context(), acct.ID)
			return err == nil && got.StatusCode() == http.StatusForbidden
		})

		// Action
		again, err := e.tn.Admin.API.AddPamAccountUserMemberWithResponse(t.Context(), acct.ID, u.ID,
			api.AddPamAccountUserMemberJSONRequestBody{Role: api.AddPamAccountUserMemberJSONBodyRoleOperator})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, again)
		require.Equal(t, []member{userMember(u, "operator")}, userMembers(t, e.tn.Admin, acct.ID))
		require.Equal(t, acct.Password, revealedPassword(t, u, acct.ID))
	})

	t.Run("should change a member's role and what it grants", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		u := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleOperator)

		// Action
		res, err := e.tn.Admin.API.UpdatePamAccountUserMemberRoleWithResponse(t.Context(), acct.ID, u.ID,
			api.UpdatePamAccountUserMemberRoleJSONRequestBody{Role: api.UpdatePamAccountUserMemberRoleJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []member{userMember(u, "connector")}, userMembers(t, e.tn.Admin, acct.ID))
		pam.RequireStatus(t, http.StatusForbidden, revealCredentials(t, u, acct.ID))
	})

	t.Run("should take away access when a member is removed", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		u := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleConnector)

		// Action
		res, err := e.tn.Admin.API.RemovePamAccountUserMemberWithResponse(t.Context(), acct.ID, u.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, userMembers(t, e.tn.Admin, acct.ID))
		got, err := u.API.GetPamAccountWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, got)
	})

	t.Run("should refuse and add nothing when the user is not a pam member", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		outsider := e.tn.NewUser(t)

		// Action
		res, err := e.tn.Admin.API.AddPamAccountUserMemberWithResponse(t.Context(), acct.ID, outsider.ID,
			api.AddPamAccountUserMemberJSONRequestBody{Role: api.AddPamAccountUserMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "Must be a PAM product member first", res)
		require.Empty(t, userMembers(t, e.tn.Admin, acct.ID))
	})

	t.Run("should refuse and keep the role when the user is added twice", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		u := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleConnector)

		// Action
		res, err := e.tn.Admin.API.AddPamAccountUserMemberWithResponse(t.Context(), acct.ID, u.ID,
			api.AddPamAccountUserMemberJSONRequestBody{Role: api.AddPamAccountUserMemberJSONBodyRoleAdmin})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "User is already a member of this account", res)
		require.Equal(t, []member{userMember(u, "connector")}, userMembers(t, e.tn.Admin, acct.ID))
	})

	t.Run("should refuse and add nothing when the expiry is not a duration", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		u := pamMember(t, e.tn)
		expiry := "soon"

		// Action
		res, err := e.tn.Admin.API.AddPamAccountUserMemberWithResponse(t.Context(), acct.ID, u.ID,
			api.AddPamAccountUserMemberJSONRequestBody{Role: api.AddPamAccountUserMemberJSONBodyRoleConnector, Expiry: &expiry})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "Invalid expiry duration 'soon'", res)
		require.Empty(t, userMembers(t, e.tn.Admin, acct.ID))
	})

	t.Run("should refuse and keep the role when callers change their own membership", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		admin := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleAdmin)

		// Action
		res, err := admin.API.UpdatePamAccountUserMemberRoleWithResponse(t.Context(), acct.ID, admin.ID,
			api.UpdatePamAccountUserMemberRoleJSONRequestBody{Role: api.UpdatePamAccountUserMemberRoleJSONBodyRoleAuditor})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You cannot modify your own membership", res)
		require.Equal(t, []member{userMember(admin, "admin")}, userMembers(t, e.tn.Admin, acct.ID))
	})

	t.Run("should refuse and keep the members when a connector adds someone", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		connector := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleConnector)
		u := pamMember(t, e.tn)

		// Action
		res, err := connector.API.AddPamAccountUserMemberWithResponse(t.Context(), acct.ID, u.ID,
			api.AddPamAccountUserMemberJSONRequestBody{Role: api.AddPamAccountUserMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You are not allowed to manage-members on pam-resource", res)
		require.Equal(t, []member{userMember(connector, "connector")}, userMembers(t, e.tn.Admin, acct.ID))
	})

	t.Run("should refuse a connector the member list", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		connector := accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleConnector)

		// Action
		res, err := connector.API.ListPamAccountMembersWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You are not allowed to manage-members on pam-resource", res)
	})

	t.Run("should answer not found and add nothing for an account in another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		other := h.NewTenant(t)
		u := pamMember(t, other)

		// Action
		res, err := other.Admin.API.AddPamAccountUserMemberWithResponse(t.Context(), acct.ID, u.ID,
			api.AddPamAccountUserMemberJSONRequestBody{Role: api.AddPamAccountUserMemberJSONBodyRoleAdmin})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, fmt.Sprintf("Account with ID '%s' not found", acct.ID), res)
		require.Empty(t, userMembers(t, e.tn.Admin, acct.ID))
	})
}

func TestPamAccountMembers_Groups(t *testing.T) {
	t.Parallel()

	t.Run("should let a user of an added group launch the account", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		u := e.tn.NewUser(t)
		g := fixture.NewGroup(t, e.tn)
		g.AddUser(t, u)
		addProductGroup(t, e.tn, g)

		// Action
		res, err := e.tn.Admin.API.AddPamAccountGroupMemberWithResponse(t.Context(), acct.ID, g.ID,
			api.AddPamAccountGroupMemberJSONRequestBody{Role: api.AddPamAccountGroupMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []member{{GroupID: &g.ID, Role: "connector"}}, groupMembers(t, e.tn.Admin, acct.ID))
		got := accessible(t, u, nil)
		require.Len(t, got.JSON200.Accounts, 1)
		require.True(t, got.JSON200.Accounts[0].CanLaunch)
	})

	t.Run("should change a group's role", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		g := pamGroupOn(t, e, acct.ID)

		// Action
		res, err := e.tn.Admin.API.UpdatePamAccountGroupMemberRoleWithResponse(t.Context(), acct.ID, g.ID,
			api.UpdatePamAccountGroupMemberRoleJSONRequestBody{Role: api.UpdatePamAccountGroupMemberRoleJSONBodyRoleAuditor})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []member{{GroupID: &g.ID, Role: "auditor"}}, groupMembers(t, e.tn.Admin, acct.ID))
	})

	t.Run("should remove a group", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		g := pamGroupOn(t, e, acct.ID)

		// Action
		res, err := e.tn.Admin.API.RemovePamAccountGroupMemberWithResponse(t.Context(), acct.ID, g.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, groupMembers(t, e.tn.Admin, acct.ID))
	})

	t.Run("should answer not found and keep the members when removing a group that is not on the account", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		g := pamGroupOn(t, e, e.account(t).ID)
		onAccount := pamGroupOn(t, e, acct.ID)

		// Action
		res, err := e.tn.Admin.API.RemovePamAccountGroupMemberWithResponse(t.Context(), acct.ID, g.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, "Group is not a member of this account", res)
		require.Equal(t, []member{{GroupID: &onAccount.ID, Role: "connector"}}, groupMembers(t, e.tn.Admin, acct.ID))
	})

	t.Run("should refuse and add nothing when the group is not a pam member", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		g := fixture.NewGroup(t, e.tn)

		// Action
		res, err := e.tn.Admin.API.AddPamAccountGroupMemberWithResponse(t.Context(), acct.ID, g.ID,
			api.AddPamAccountGroupMemberJSONRequestBody{Role: api.AddPamAccountGroupMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "Must be a PAM product member first", res)
		require.Empty(t, groupMembers(t, e.tn.Admin, acct.ID))
	})

	t.Run("should list only groups in the group member list", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		g := pamGroupOn(t, e, acct.ID)
		accountMember(t, e.tn, acct.ID, api.AddPamAccountUserMemberJSONBodyRoleConnector)

		// Action
		groups := groupMembers(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equal(t, []member{{GroupID: &g.ID, Role: "connector"}}, groups)
	})
}

func pamGroupOn(t *testing.T, e *pamEnv, accountID uuid.UUID) *fixture.Group {
	t.Helper()
	g := fixture.NewGroup(t, e.tn)
	addProductGroup(t, e.tn, g)
	res, err := e.tn.Admin.API.AddPamAccountGroupMemberWithResponse(t.Context(), accountID, g.ID,
		api.AddPamAccountGroupMemberJSONRequestBody{Role: api.AddPamAccountGroupMemberJSONBodyRoleConnector})
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	return g
}

func TestPamAccountMembers_Identities(t *testing.T) {
	t.Parallel()

	t.Run("should list an identity added to the account", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		mi := e.tn.NewMachineIdentity(t)
		addProductIdentity(t, e.tn, mi)

		// Action
		res, err := e.tn.Admin.API.AddPamAccountIdentityMemberWithResponse(t.Context(), acct.ID, mi.ID,
			api.AddPamAccountIdentityMemberJSONRequestBody{Role: api.AddPamAccountIdentityMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []member{{IdentityID: &mi.ID, Role: "connector"}}, identityMembers(t, e.tn.Admin, acct.ID))
		require.Equal(t, acct.Name, getAccount(t, mi, acct.ID).Name)
	})

	t.Run("should change an identity's role", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		mi := pamIdentityOn(t, e, acct.ID)

		// Action
		res, err := e.tn.Admin.API.UpdatePamAccountIdentityMemberRoleWithResponse(t.Context(), acct.ID, mi.ID,
			api.UpdatePamAccountIdentityMemberRoleJSONRequestBody{Role: api.UpdatePamAccountIdentityMemberRoleJSONBodyRoleOperator})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []member{{IdentityID: &mi.ID, Role: "operator"}}, identityMembers(t, e.tn.Admin, acct.ID))
		require.Equal(t, acct.Password, revealedPassword(t, mi, acct.ID))
	})

	t.Run("should take away access when an identity is removed", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		mi := pamIdentityOn(t, e, acct.ID)

		// Action
		res, err := e.tn.Admin.API.RemovePamAccountIdentityMemberWithResponse(t.Context(), acct.ID, mi.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, identityMembers(t, e.tn.Admin, acct.ID))
		got, err := mi.API.GetPamAccountWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, got)
	})

	t.Run("should refuse and add nothing when the identity is not a pam member", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		mi := e.tn.NewMachineIdentity(t)

		// Action
		res, err := e.tn.Admin.API.AddPamAccountIdentityMemberWithResponse(t.Context(), acct.ID, mi.ID,
			api.AddPamAccountIdentityMemberJSONRequestBody{Role: api.AddPamAccountIdentityMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "Must be a PAM product member first", res)
		require.Empty(t, identityMembers(t, e.tn.Admin, acct.ID))
	})

	t.Run("should refuse and keep the role when an identity changes its own membership", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		acct := e.account(t)
		mi := e.tn.NewMachineIdentity(t)
		addProductIdentity(t, e.tn, mi)
		res, err := e.tn.Admin.API.AddPamAccountIdentityMemberWithResponse(t.Context(), acct.ID, mi.ID,
			api.AddPamAccountIdentityMemberJSONRequestBody{Role: api.AddPamAccountIdentityMemberJSONBodyRoleAdmin})
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)

		// Action
		upd, err := mi.API.UpdatePamAccountIdentityMemberRoleWithResponse(t.Context(), acct.ID, mi.ID,
			api.UpdatePamAccountIdentityMemberRoleJSONRequestBody{Role: api.UpdatePamAccountIdentityMemberRoleJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You cannot modify your own membership", upd)
		require.Equal(t, []member{{IdentityID: &mi.ID, Role: "admin"}}, identityMembers(t, e.tn.Admin, acct.ID))
	})
}

func pamIdentityOn(t *testing.T, e *pamEnv, accountID uuid.UUID) *harness.Principal {
	t.Helper()
	mi := e.tn.NewMachineIdentity(t)
	addProductIdentity(t, e.tn, mi)
	res, err := e.tn.Admin.API.AddPamAccountIdentityMemberWithResponse(t.Context(), accountID, mi.ID,
		api.AddPamAccountIdentityMemberJSONRequestBody{Role: api.AddPamAccountIdentityMemberJSONBodyRoleConnector})
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	return mi
}
