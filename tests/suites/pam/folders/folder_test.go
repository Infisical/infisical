package folders_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamFolder_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should create a folder its creator administers when a product admin creates it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		creator := newPamUser(t, tn, productAdmin)
		name := "folder-" + id.Short()

		// Action
		res, err := creator.API.CreatePamFolderWithResponse(t.Context(), api.CreatePamFolderJSONRequestBody{
			Name: name, Description: new("databases for payments"),
		})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		folder := pam.Folder{ID: res.JSON200.Folder.Id, Name: name}
		got, err := creator.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, got)
		require.Equal(t, name, got.JSON200.Folder.Name)
		require.Equal(t, "databases for payments", *got.JSON200.Folder.Description)
		require.Equal(t, map[uuid.UUID]string{creator.ID: roleAdmin}, userRoles(t, creator, folder))
	})

	t.Run("should refuse and keep one folder when the same name is created twice", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)

		// Action
		res, err := tn.Admin.API.CreatePamFolderWithResponse(t.Context(), api.CreatePamFolderJSONRequestBody{Name: folder.Name})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, fmt.Sprintf("A folder named %q already exists", folder.Name), res)
		require.Equal(t, map[uuid.UUID]string{folder.ID: folder.Name},
			folderNames(t, tn.Admin, &api.ListPamFoldersParams{Search: new(folder.Name)}))
	})

	t.Run("should accept a name another organization already uses", func(t *testing.T) {
		t.Parallel()

		// Setup
		other := h.NewTenant(t)
		taken := pam.NewFolder(t, other)
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.CreatePamFolderWithResponse(t.Context(), api.CreatePamFolderJSONRequestBody{Name: taken.Name})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.NotEqual(t, taken.ID, res.JSON200.Folder.Id)
		require.Equal(t, taken.Name, folderName(t, other.Admin, taken))
	})

	t.Run("should refuse a name that is not a slug and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.CreatePamFolderWithResponse(t.Context(), api.CreatePamFolderJSONRequestBody{Name: "Prod Databases"})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Empty(t, folderNames(t, tn.Admin, nil))
	})

	t.Run("should refuse a product member and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		member := newPamUser(t, tn, productMember)

		// Action
		res, err := member.API.CreatePamFolderWithResponse(t.Context(), api.CreatePamFolderJSONRequestBody{Name: "folder-" + id.Short()})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "Only PAM product admins can perform this action", res)
		require.Empty(t, folderNames(t, tn.Admin, nil))
	})
}

func TestPamFolder_Get(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should count the folder's accounts", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		setup := newAccountSetup(t, tn)
		folder := pam.NewFolder(t, tn)
		setup.newAccount(t, tn, folder)
		setup.newAccount(t, tn, pam.NewFolder(t, tn))

		// Action
		res, err := tn.Admin.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, folder.Name, res.JSON200.Folder.Name)
		require.InDelta(t, 1, res.JSON200.Folder.AccountCount, 0)
	})

	t.Run("should refuse a product member who holds no role on the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		outsider := newPamUser(t, tn, productMember)

		// Action
		res, err := outsider.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
	})

	t.Run("should refuse a product admin who holds no role on the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		admin := newPamUser(t, tn, productAdmin)

		// Action
		res, err := admin.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
	})

	t.Run("should not reveal another organization's folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		other := h.NewTenant(t)
		folder := pam.NewFolder(t, other)
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
		require.Equal(t, folder.Name, folderName(t, other.Admin, folder))
	})
}

func TestPamFolder_List(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list only the folders the caller holds a role on", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		mine := pam.NewFolder(t, tn)
		pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, mine, member, roleConnector)

		// Action
		got := folderNames(t, member, nil)

		// Assert
		require.Equal(t, map[uuid.UUID]string{mine.ID: mine.Name}, got)
	})

	t.Run("should list only the folders whose name matches the search", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		match := pam.NewFolder(t, tn)
		pam.NewFolder(t, tn)

		// Action
		got := folderNames(t, tn.Admin, &api.ListPamFoldersParams{Search: new(match.Name)})

		// Assert
		require.Equal(t, map[uuid.UUID]string{match.ID: match.Name}, got)
	})

	t.Run("should list every folder with the caller's access when an org admin includes non-member folders", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		own := pam.NewFolder(t, tn)
		other := newPamUser(t, tn, productAdmin)
		closed := pam.NewFolder(t, tn, pam.As(other))
		joined := pam.NewFolder(t, tn, pam.As(other))
		grant(t, other, joined, tn.Admin, roleAuditor)

		// Action
		res, err := tn.Admin.API.ListPamFoldersWithResponse(t.Context(), &api.ListPamFoldersParams{
			IncludeNonMemberFolders: new(api.ListPamFoldersParamsIncludeNonMemberFoldersTrue),
		})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		access := map[uuid.UUID]string{}
		for _, f := range res.JSON200.Folders {
			require.NotNil(t, f.CallerAccess, "folder %s", f.Name)
			access[f.Id] = string(*f.CallerAccess)
		}
		require.Equal(t, map[uuid.UUID]string{own.ID: "admin", joined.ID: "member", closed.ID: "none"}, access)
	})

	t.Run("should leave out folders the caller holds no role on when a non org admin includes non-member folders", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productAdmin)
		own := pam.NewFolder(t, tn, pam.As(member))

		// Action
		got := folderNames(t, member, &api.ListPamFoldersParams{
			IncludeNonMemberFolders: new(api.ListPamFoldersParamsIncludeNonMemberFoldersTrue),
		})

		// Assert
		require.Equal(t, map[uuid.UUID]string{own.ID: own.Name}, got)
	})
}

func TestPamFolder_Update(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should store a new name and description", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		name := "renamed-" + id.Short()

		// Action
		res, err := tn.Admin.API.UpdatePamFolderWithResponse(t.Context(), folder.ID, api.UpdatePamFolderJSONRequestBody{
			Name: new(name), Description: new("moved to the new cluster"),
		})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		got, err := tn.Admin.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, got)
		require.Equal(t, name, got.JSON200.Folder.Name)
		require.Equal(t, "moved to the new cluster", *got.JSON200.Folder.Description)
	})

	t.Run("should refuse a name another folder has and keep both names", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		taken := pam.NewFolder(t, tn)

		// Action
		res, err := tn.Admin.API.UpdatePamFolderWithResponse(t.Context(), folder.ID, api.UpdatePamFolderJSONRequestBody{Name: new(taken.Name)})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, fmt.Sprintf("A folder named %q already exists", taken.Name), res)
		require.Equal(t, map[uuid.UUID]string{folder.ID: folder.Name, taken.ID: taken.Name},
			folderNames(t, tn.Admin, nil))
	})

	t.Run("should refuse a connector and keep the folder's name", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		connector := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, connector, roleConnector)

		// Action
		res, err := connector.API.UpdatePamFolderWithResponse(t.Context(), folder.ID, api.UpdatePamFolderJSONRequestBody{Name: new("renamed-" + id.Short())})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
		require.Equal(t, folder.Name, folderName(t, tn.Admin, folder))
	})
}

func TestPamFolder_Delete(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should delete an empty folder and drop it from the list", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		kept := pam.NewFolder(t, tn)

		// Action
		res, err := tn.Admin.API.DeletePamFolderWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, folder.ID, res.JSON200.Folder.Id)
		require.Equal(t, map[uuid.UUID]string{kept.ID: kept.Name}, folderNames(t, tn.Admin, nil))
	})

	t.Run("should refuse to delete a folder that holds accounts and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		setup := newAccountSetup(t, tn)
		folder := pam.NewFolder(t, tn)
		setup.newAccount(t, tn, folder)

		// Action
		res, err := tn.Admin.API.DeletePamFolderWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest,
			fmt.Sprintf("Cannot delete folder %q because it contains 1 account(s)", folder.Name), res)
		require.Equal(t, folder.Name, folderName(t, tn.Admin, folder))
	})

	t.Run("should refuse a connector and keep the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		connector := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, connector, roleConnector)

		// Action
		res, err := connector.API.DeletePamFolderWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
		require.Equal(t, folder.Name, folderName(t, tn.Admin, folder))
	})

	t.Run("should refuse another organization's folder and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		other := h.NewTenant(t)
		folder := pam.NewFolder(t, other)
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.DeletePamFolderWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
		require.Equal(t, folder.Name, folderName(t, other.Admin, folder))
	})
}
