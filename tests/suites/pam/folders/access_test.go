package folders_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamFolder_MemberAccess(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should show a folder member the folder's accounts and not another folder's", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		setup := newAccountSetup(t, tn)
		folder := pam.NewFolder(t, tn)
		mine := setup.newAccount(t, tn, folder)
		setup.newAccount(t, tn, pam.NewFolder(t, tn))
		member := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, member, roleConnector)

		// Action
		res, err := member.API.ListPamAccountsWithResponse(t.Context(), &api.ListPamAccountsParams{})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		var ids []uuid.UUID
		for _, a := range res.JSON200.Accounts {
			ids = append(ids, a.Id)
		}
		require.Equal(t, []uuid.UUID{mine.ID}, ids)
	})

	t.Run("should show a product member without folder roles no accounts", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		setup := newAccountSetup(t, tn)
		folder := pam.NewFolder(t, tn)
		setup.newAccount(t, tn, folder)
		outsider := newPamUser(t, tn, productMember)

		// Action
		res, err := outsider.API.ListPamAccountsWithResponse(t.Context(), &api.ListPamAccountsParams{FolderId: &folder.ID})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, res.JSON200.Accounts)
	})

	t.Run("should refuse a product member without folder roles the folder's members", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		outsider := newPamUser(t, tn, productMember)

		// Action
		res, err := outsider.API.ListPamFolderMembersWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
	})

	t.Run("should refuse an organization member outside the PAM product", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		stranger := tn.NewUser(t)

		// Action
		res, err := stranger.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
	})
}

func TestPamFolder_Permissions(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should give a folder admin the folder's member roster", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		connector := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, connector, roleConnector)

		// Action
		res, err := tn.Admin.API.GetPamFolderPermissionsWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.NotEmpty(t, res.JSON200.Data.Permissions)
		roles := map[string]string{}
		for _, m := range res.JSON200.Data.Memberships {
			require.NotNil(t, m.ActorUserId)
			require.Len(t, m.Roles, 1)
			roles[*m.ActorUserId] = m.Roles[0].Role
		}
		require.Equal(t, map[string]string{tn.Admin.ID.String(): roleAdmin}, roles)
	})

	t.Run("should give a connector their permissions and no member roster", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		connector := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, connector, roleConnector)

		// Action
		res, err := connector.API.GetPamFolderPermissionsWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.NotEmpty(t, res.JSON200.Data.Permissions)
		require.Empty(t, res.JSON200.Data.Memberships)
	})

	t.Run("should refuse a product member who holds no role on the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		outsider := newPamUser(t, tn, productMember)

		// Action
		res, err := outsider.API.GetPamFolderPermissionsWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
	})

	t.Run("should not find another organization's folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		other := h.NewTenant(t)
		folder := pam.NewFolder(t, other)
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.GetPamFolderPermissionsWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, "Folder with ID '"+folder.ID.String()+"' not found", res)
	})
}

func TestPamFolder_GrantAdminAccess(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should make an org admin with no folder role a folder admin", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		owner := newPamUser(t, tn, productAdmin)
		folder := pam.NewFolder(t, tn, pam.As(owner))

		// Action
		res, err := tn.Admin.API.GrantPamFolderAdminAccessWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, roleAdmin, res.JSON200.Role)
		require.Equal(t, map[uuid.UUID]string{owner.ID: roleAdmin, tn.Admin.ID: roleAdmin}, userRoles(t, owner, folder))
		require.Equal(t, folder.Name, folderName(t, tn.Admin, folder))
	})

	t.Run("should replace an org admin's lower folder role with admin", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		owner := newPamUser(t, tn, productAdmin)
		folder := pam.NewFolder(t, tn, pam.As(owner))
		grant(t, owner, folder, tn.Admin, roleAuditor)

		// Action
		res, err := tn.Admin.API.GrantPamFolderAdminAccessWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[uuid.UUID]string{owner.ID: roleAdmin, tn.Admin.ID: roleAdmin}, userRoles(t, owner, folder))
	})

	t.Run("should refuse an org admin who already administers the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)

		// Action
		res, err := tn.Admin.API.GrantPamFolderAdminAccessWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusConflict, `You're already an admin of folder "`+folder.Name+`"`, res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should refuse a product admin without the org admin role and grant nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		productAdminUser := newPamUser(t, tn, productAdmin)

		// Action
		res, err := productAdminUser.API.GrantPamFolderAdminAccessWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "Only organization admins can join a PAM folder as admin", res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should not find another organization's folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		other := h.NewTenant(t)
		folder := pam.NewFolder(t, other)
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.GrantPamFolderAdminAccessWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, "Folder with ID '"+folder.ID.String()+"' not found", res)
		require.Equal(t, map[uuid.UUID]string{other.Admin.ID: roleAdmin}, userRoles(t, other.Admin, folder))
	})
}
