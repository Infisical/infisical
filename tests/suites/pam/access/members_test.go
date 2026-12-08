package access_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"github.com/stretchr/testify/require"
)

func TestPamProductMembers_Users(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list a user added by id with the role it was given", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		u := tn.NewUser(t)

		// Action
		res, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
			Role: "member", UserIds: &[]openapi_types.UUID{u.ID},
		})

		// Assert
		require.NoErrorf(t, err, "adding the user")
		pam.RequireStatus(t, http.StatusOK, res)
		require.Len(t, res.JSON200.Memberships, 1)
		require.Equal(t, "member", productRole(t, tn, u.ID))
	})

	t.Run("should add a user named by email", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		u := tn.NewUser(t)

		// Action
		res, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
			Role: "admin", Emails: &[]openapi_types.Email{openapi_types.Email(strings.ToLower(u.Email))},
		})

		// Assert
		require.NoErrorf(t, err, "adding the user by email")
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, "admin", productRole(t, tn, u.ID))
	})

	t.Run("should skip a user who is already a member and keep their role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		u := tn.NewUser(t)
		addProductUser(t, tn, u, "admin")

		// Action
		res, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
			Role: "member", UserIds: &[]openapi_types.UUID{u.ID},
		})

		// Assert
		require.NoErrorf(t, err, "adding the user again")
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []string{u.ID.String()}, res.JSON200.Skipped)
		require.Equal(t, "admin", productRole(t, tn, u.ID))
	})

	t.Run("should refuse an email that is no member of the organization and add nobody", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		u := tn.NewUser(t)
		stranger := strings.ToLower(tn.Email("stranger"))

		// Action
		res, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
			Role:    "member",
			UserIds: &[]openapi_types.UUID{u.ID},
			Emails:  &[]openapi_types.Email{openapi_types.Email(stranger)},
		})

		// Assert
		requireAPIError(t, res, err, http.StatusBadRequest, "BadRequest",
			"Cannot add '"+stranger+"' to Privileged Access Manager because they are not an active member of this organization. Invite them to the organization first.")
		require.Empty(t, productRole(t, tn, u.ID))
	})

	t.Run("should change a user's role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		u := tn.NewUser(t)
		addProductUser(t, tn, u, "member")

		// Action
		res, err := tn.Admin.API.UpdatePamProductUserMemberRoleWithResponse(t.Context(), u.ID,
			api.UpdatePamProductUserMemberRoleJSONRequestBody{Role: "admin"})

		// Assert
		require.NoErrorf(t, err, "updating the role")
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, "admin", productRole(t, tn, u.ID))
		require.True(t, capabilitiesOf(t, u).ProductAdmin)
	})

	t.Run("should refuse to update a user who is not a member", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		u := tn.NewUser(t)

		// Action
		res, err := tn.Admin.API.UpdatePamProductUserMemberRoleWithResponse(t.Context(), u.ID,
			api.UpdatePamProductUserMemberRoleJSONRequestBody{Role: "admin"})

		// Assert
		requireAPIError(t, res, err, http.StatusNotFound, "NotFound", "User is not a member of this PAM product")
		require.Empty(t, productRole(t, tn, u.ID))
	})

	t.Run("should remove a user from the product", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		u := tn.NewUser(t)
		addProductUser(t, tn, u, "member")

		// Action
		res, err := tn.Admin.API.RemovePamProductUserMemberWithResponse(t.Context(), u.ID)

		// Assert
		require.NoErrorf(t, err, "removing the user")
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, productRole(t, tn, u.ID))
	})

	t.Run("should refuse an admin demoting themselves and keep them admin", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.UpdatePamProductUserMemberRoleWithResponse(t.Context(), tn.Admin.ID,
			api.UpdatePamProductUserMemberRoleJSONRequestBody{Role: "member"})

		// Assert
		requireAPIError(t, res, err, http.StatusForbidden, "ForbiddenError", cannotModifySelf)
		require.Equal(t, "admin", productRole(t, tn, tn.Admin.ID))
	})

	t.Run("should refuse an admin removing themselves and keep them a member", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.RemovePamProductUserMemberWithResponse(t.Context(), tn.Admin.ID)

		// Assert
		requireAPIError(t, res, err, http.StatusForbidden, "ForbiddenError", cannotModifySelf)
		require.Equal(t, "admin", productRole(t, tn, tn.Admin.ID))
	})

	t.Run("should refuse a product member adding a user", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		member := tn.NewUser(t)
		addProductUser(t, tn, member, "member")
		u := tn.NewUser(t)

		// Action
		res, err := member.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
			Role: "member", UserIds: &[]openapi_types.UUID{u.ID},
		})

		// Assert
		requireAPIError(t, res, err, http.StatusForbidden, "ForbiddenError", notProductAdmin)
		require.Empty(t, productRole(t, tn, u.ID))
	})

	t.Run("should let a product member list the product's users", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		member := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, member, "member")

		// Action
		res, err := member.API.ListPamProductMembersWithResponse(t.Context())

		// Assert
		require.NoErrorf(t, err, "listing users as a member")
		pam.RequireStatus(t, http.StatusOK, res)
		require.Len(t, res.JSON200.Members, 1)
		require.Equal(t, tn.Admin.ID, *res.JSON200.Members[0].UserId)
	})
}

func TestPamProductMembers_Groups(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list a group added with the role it was given", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := fixture.NewGroup(t, tn)

		// Action
		res, err := tn.Admin.API.AddPamProductGroupMemberWithResponse(t.Context(), g.ID,
			api.AddPamProductGroupMemberJSONRequestBody{Role: "admin"})

		// Assert
		require.NoErrorf(t, err, "adding the group")
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, "admin", productRole(t, tn, g.ID))
	})

	t.Run("should refuse a group that is already a member and keep its role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := fixture.NewGroup(t, tn)
		addProductGroup(t, tn, g, "member")

		// Action
		res, err := tn.Admin.API.AddPamProductGroupMemberWithResponse(t.Context(), g.ID,
			api.AddPamProductGroupMemberJSONRequestBody{Role: "admin"})

		// Assert
		requireAPIError(t, res, err, http.StatusBadRequest, "BadRequest", "Group is already a member of this PAM product")
		require.Equal(t, "member", productRole(t, tn, g.ID))
	})

	t.Run("should give a group's users product admin when the group is promoted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g, u := groupWithUser(t, tn)
		addProductGroup(t, tn, g, "member")

		// Action
		res, err := tn.Admin.API.UpdatePamProductGroupMemberRoleWithResponse(t.Context(), g.ID,
			api.UpdatePamProductGroupMemberRoleJSONRequestBody{Role: "admin"})

		// Assert
		require.NoErrorf(t, err, "promoting the group")
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, "admin", productRole(t, tn, g.ID))
		require.True(t, capabilitiesOf(t, u).ProductAdmin)
	})

	t.Run("should remove a group from the product", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := fixture.NewGroup(t, tn)
		addProductGroup(t, tn, g, "member")

		// Action
		res, err := tn.Admin.API.RemovePamProductGroupMemberWithResponse(t.Context(), g.ID)

		// Assert
		require.NoErrorf(t, err, "removing the group")
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, productRole(t, tn, g.ID))
	})

	t.Run("should refuse to remove a group that is not a member", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := fixture.NewGroup(t, tn)

		// Action
		res, err := tn.Admin.API.RemovePamProductGroupMemberWithResponse(t.Context(), g.ID)

		// Assert
		requireAPIError(t, res, err, http.StatusNotFound, "NotFound", "Group is not a member of this PAM product")
	})

	t.Run("should refuse a product member adding a group", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		member := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, member, "member")
		g := fixture.NewGroup(t, tn)

		// Action
		res, err := member.API.AddPamProductGroupMemberWithResponse(t.Context(), g.ID,
			api.AddPamProductGroupMemberJSONRequestBody{Role: "member"})

		// Assert
		requireAPIError(t, res, err, http.StatusForbidden, "ForbiddenError", notProductAdmin)
		require.Empty(t, productRole(t, tn, g.ID))
	})
}

func TestPamProductMembers_Identities(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list an identity added with its name and role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		i := tn.NewMachineIdentity(t)

		// Action
		res, err := tn.Admin.API.AddPamProductIdentityMemberWithResponse(t.Context(), i.ID,
			api.AddPamProductIdentityMemberJSONRequestBody{Role: "member"})

		// Assert
		require.NoErrorf(t, err, "adding the identity")
		pam.RequireStatus(t, http.StatusOK, res)
		list, err := tn.Admin.API.ListPamProductIdentityMembersWithResponse(t.Context())
		require.NoErrorf(t, err, "listing identities")
		pam.RequireStatus(t, http.StatusOK, list)
		require.Len(t, list.JSON200.Members, 1)
		require.Equal(t, i.Name, list.JSON200.Members[0].Name)
		require.Equal(t, "member", list.JSON200.Members[0].Role)
	})

	t.Run("should refuse an identity that is already a member", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		i := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, i, "member")

		// Action
		res, err := tn.Admin.API.AddPamProductIdentityMemberWithResponse(t.Context(), i.ID,
			api.AddPamProductIdentityMemberJSONRequestBody{Role: "admin"})

		// Assert
		requireAPIError(t, res, err, http.StatusBadRequest, "BadRequest", "Identity is already a member of this PAM product")
		require.Equal(t, "member", productRole(t, tn, i.ID))
	})

	t.Run("should let an identity added as admin add members", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		admin := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, admin, "admin")
		u := tn.NewUser(t)

		// Action
		res, err := admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
			Role: "member", UserIds: &[]openapi_types.UUID{u.ID},
		})

		// Assert
		require.NoErrorf(t, err, "adding a user as an admin identity")
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, "member", productRole(t, tn, u.ID))
	})

	t.Run("should refuse a member identity promoting itself and keep it a member", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		i := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, i, "member")

		// Action
		res, err := i.API.UpdatePamProductIdentityMemberRoleWithResponse(t.Context(), i.ID,
			api.UpdatePamProductIdentityMemberRoleJSONRequestBody{Role: "admin"})

		// Assert
		requireAPIError(t, res, err, http.StatusForbidden, "ForbiddenError", notProductAdmin)
		require.Equal(t, "member", productRole(t, tn, i.ID))
	})

	t.Run("should refuse an admin identity demoting itself", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		i := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, i, "admin")

		// Action
		res, err := i.API.UpdatePamProductIdentityMemberRoleWithResponse(t.Context(), i.ID,
			api.UpdatePamProductIdentityMemberRoleJSONRequestBody{Role: "member"})

		// Assert
		requireAPIError(t, res, err, http.StatusForbidden, "ForbiddenError", cannotModifySelf)
		require.Equal(t, "admin", productRole(t, tn, i.ID))
	})

	t.Run("should drop an identity's folder memberships when it leaves the product", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		est := newEstate(t, tn, false)
		i := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, i, "member")
		addFolderPrincipal(t, tn, est.folder, i, "operator")

		// Action
		res, err := tn.Admin.API.RemovePamProductIdentityMemberWithResponse(t.Context(), i.ID)

		// Assert
		require.NoErrorf(t, err, "removing the identity")
		pam.RequireStatus(t, http.StatusOK, res)
		folder, err := tn.Admin.API.ListPamFolderIdentityMembersWithResponse(t.Context(), est.folder.ID)
		require.NoErrorf(t, err, "listing the folder's identities")
		pam.RequireStatus(t, http.StatusOK, folder)
		require.Empty(t, folder.JSON200.Members)
	})

	t.Run("should refuse a folder role to an identity outside the product", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		est := newEstate(t, tn, false)
		i := tn.NewMachineIdentity(t)

		// Action
		res, err := tn.Admin.API.AddPamFolderIdentityMemberWithResponse(t.Context(), est.folder.ID, i.ID,
			api.AddPamFolderIdentityMemberJSONRequestBody{Role: "operator"})

		// Assert
		requireAPIError(t, res, err, http.StatusBadRequest, "BadRequest", "Must be a PAM product member first")
		require.Equal(t, http.StatusForbidden, reveal(t, i, est.account).status)
	})
}
