package access_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"github.com/stretchr/testify/require"
)

func TestPamAccess_CrossTenant(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse adding another organization's identity", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		i := other.NewMachineIdentity(t)

		// Action
		res, err := tn.Admin.API.AddPamProductIdentityMemberWithResponse(t.Context(), i.ID,
			api.AddPamProductIdentityMemberJSONRequestBody{Role: "admin"})

		// Assert
		requireAPIError(t, res, err, http.StatusBadRequest, "BadRequest", "Identity must be an active member of this organization")
		require.Empty(t, productRole(t, tn, i.ID))
	})

	t.Run("should refuse adding another organization's user", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		u := other.NewUser(t)

		// Action
		res, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
			Role: "admin", UserIds: &[]openapi_types.UUID{u.ID},
		})

		// Assert
		requireAPIError(t, res, err, http.StatusBadRequest, "BadRequest", fmt.Sprintf(
			"Cannot add '%s' to Privileged Access Manager because they are not an active member of this organization. Invite them to the organization first.", u.ID))
		require.Empty(t, productRole(t, tn, u.ID))
	})

	t.Run("should refuse adding another organization's group", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		g := fixture.NewGroup(t, other)

		// Action
		res, err := tn.Admin.API.AddPamProductGroupMemberWithResponse(t.Context(), g.ID,
			api.AddPamProductGroupMemberJSONRequestBody{Role: "admin"})

		// Assert
		requireAPIError(t, res, err, http.StatusBadRequest, "BadRequest", "Group does not belong to this organization")
		require.Empty(t, productRole(t, tn, g.ID))
	})

	t.Run("should not find another organization's account when its admin reveals the credentials", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		est := newEstate(t, tn, false)

		// Action
		res, err := other.Admin.API.GetPamAccountCredentialsWithResponse(t.Context(), est.account.ID,
			api.GetPamAccountCredentialsJSONRequestBody{})

		// Assert
		requireAPIError(t, res, err, http.StatusNotFound, "NotFound",
			fmt.Sprintf("Account with ID '%s' not found", est.account.ID))
	})

	t.Run("should not find another organization's account when its admin reads it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		est := newEstate(t, tn, false)

		// Action
		res, err := other.Admin.API.GetPamAccountWithResponse(t.Context(), est.account.ID)

		// Assert
		requireAPIError(t, res, err, http.StatusNotFound, "NotFound",
			fmt.Sprintf("Account with ID '%s' not found", est.account.ID))
	})

	t.Run("should not find another organization's folder when its admin launches by path", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		est := newEstate(t, tn, false)

		// Action
		res, err := other.Admin.API.PamAccountAccessWithResponse(t.Context(),
			api.PamAccountAccessJSONRequestBody{Path: est.account.Path()})

		// Assert
		requireAPIError(t, res, err, http.StatusNotFound, "NotFound",
			fmt.Sprintf("Folder '%s' not found", est.folder.Name))
	})

	t.Run("should leave the folder's members unchanged when another organization's admin adds a member", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		est := newEstate(t, tn, false)

		// Action
		res, err := other.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), est.folder.ID, other.Admin.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: "admin"})

		// Assert
		require.NoError(t, err)
		require.NotEqualf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.NotContains(t, folderUserIDs(t, tn, est.folder), other.Admin.ID)
	})
}

func folderUserIDs(t *testing.T, tn *harness.Tenant, folder pam.Folder) []uuid.UUID {
	t.Helper()
	res, err := tn.Admin.API.ListPamFolderMembersWithResponse(t.Context(), folder.ID)
	require.NoErrorf(t, err, "listing the folder's members")
	pam.RequireStatus(t, http.StatusOK, res)
	ids := []uuid.UUID{}
	for _, m := range res.JSON200.Members {
		if m.UserId != nil {
			ids = append(ids, *m.UserId)
		}
	}
	return ids
}
