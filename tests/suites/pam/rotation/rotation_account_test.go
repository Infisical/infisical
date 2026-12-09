package rotation_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamRotationAccount_Set(t *testing.T) {
	t.Parallel()

	t.Run("should make the account ready to rotate itself when it is its own rotation account", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)

		// Action
		res := setRotationAccount(t, e.tn.Admin, acct.ID, &acct.ID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t, acct.ID.String(), *res.JSON200.RotationAccountId)
		got := rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation
		require.True(t, got.IsReady)
		require.Equal(t, acct.ID.String(), *got.RotationAccountId)
		require.Equal(t, acct.Name, *got.RotationAccountName)
	})

	t.Run("should record another account on the same resource as the rotation account", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		rotator := e.account(t)

		// Action
		res := setRotationAccount(t, e.tn.Admin, acct.ID, &rotator.ID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		got := rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation
		require.True(t, got.IsReady)
		require.Equal(t, rotator.ID.String(), *got.RotationAccountId)
		require.Equal(t, rotator.Name, *got.RotationAccountName)
	})

	t.Run("should leave the account not ready to rotate when the rotation account is cleared", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)

		// Action
		res := setRotationAccount(t, e.tn.Admin, acct.ID, nil)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Nil(t, res.JSON200.RotationAccountId)
		got := rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation
		require.False(t, got.IsReady)
		require.Nil(t, got.RotationAccountId)
	})

	t.Run("should refuse and keep the current rotation account when the rotation account is in another organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		other := setupOffline(t)
		acct := e.account(t)
		foreign := other.account(t)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)

		// Action
		res := setRotationAccount(t, e.tn.Admin, acct.ID, &foreign.ID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Rotation account not found in this project", apierr.Message(res.Body))
		require.Equal(t, acct.ID.String(), *rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation.RotationAccountId)
	})

	t.Run("should refuse and keep the current rotation account when the rotation account is on another resource", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		elsewhere := e.rawAccount(t, e.folder, "r_elsewhere", "pw", e.target.Port+1)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)

		// Action
		res := setRotationAccount(t, e.tn.Admin, acct.ID, &elsewhere)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Rotation account must be on the same resource (host and port) as this account", apierr.Message(res.Body))
		require.Equal(t, acct.ID.String(), *rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation.RotationAccountId)
	})

	t.Run("should refuse and keep the current rotation account when the rotation account logs in as the same role", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		twin := e.rawAccount(t, e.folder, acct.Username, acct.Password, e.target.Port)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)

		// Action
		res := setRotationAccount(t, e.tn.Admin, acct.ID, &twin)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Rotation account is the same identity as this account, so rotating it would invalidate its own credential. Set this account to rotate itself, or choose a different privileged account.", apierr.Message(res.Body))
		require.Equal(t, acct.ID.String(), *rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation.RotationAccountId)
	})

	t.Run("should refuse and keep the current rotation account when the actor cannot view the rotation account's credential", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		otherFolder := pam.NewFolder(t, e.tn)
		rotator := pam.NewAccount(t, e.tn, e.target, otherFolder, e.tmpl)
		member := newFolderMember(t, e.tn, e.folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)
		mustSetRotationAccount(t, member, acct.ID, acct.ID)

		// Action
		res := setRotationAccount(t, member, acct.ID, &rotator.ID)

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t, acct.ID.String(), *rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation.RotationAccountId)
	})

	t.Run("should refuse and leave the account unconfigured when the actor is a folder operator", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		operator := newFolderMember(t, e.tn, e.folder, api.AddPamFolderUserMemberJSONBodyRoleOperator)

		// Action
		res := setRotationAccount(t, operator, acct.ID, &acct.ID)

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Nil(t, rotation(t, e.tn.Admin, acct.ID).JSON200.Rotation.RotationAccountId)
	})

	t.Run("should answer not found when the account does not exist", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		missing := uuid.New()

		// Action
		res := setRotationAccount(t, e.tn.Admin, missing, &missing)

		// Assert
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, "Account with ID '"+missing.String()+"' not found", apierr.Message(res.Body))
	})
}

func TestPamRotationAccount_ListCandidates(t *testing.T) {
	t.Parallel()

	t.Run("should list the accounts on the same resource, the account itself included, and leave out other resources", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		peer := e.account(t)
		elsewhere := e.rawAccount(t, e.folder, "r_elsewhere", "pw", e.target.Port+1)

		// Action
		res, err := e.tn.Admin.API.ListPamRotationAccountCandidatesWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		got := candidateIDs(res)
		require.ElementsMatch(t, []string{acct.ID.String(), peer.ID.String()}, got)
		require.NotContains(t, got, elsewhere.String())
		require.Len(t, res.JSON200.Candidates, 1)
		require.Equal(t, e.folder.ID.String(), *res.JSON200.Candidates[0].FolderId)
		require.Equal(t, e.target.Host, res.JSON200.Candidates[0].Accounts[0].Host)
	})

	t.Run("should leave out accounts whose credential the actor cannot view", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		hidden := pam.NewAccount(t, e.tn, e.target, pam.NewFolder(t, e.tn), e.tmpl)
		member := newFolderMember(t, e.tn, e.folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)

		// Action
		res, err := member.API.ListPamRotationAccountCandidatesWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		got := candidateIDs(res)
		require.Contains(t, got, acct.ID.String())
		require.NotContains(t, got, hidden.ID.String())
	})
}

func candidateIDs(res *api.ListPamRotationAccountCandidatesResponse) []string {
	var ids []string
	for _, group := range res.JSON200.Candidates {
		for _, a := range group.Accounts {
			ids = append(ids, a.Id)
		}
	}
	return ids
}
