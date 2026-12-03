package folders_test

import (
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

func TestPamFolderMembership_User(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should add a product member with the given role and let them read the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productMember)

		// Action
		res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, member.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRoleOperator})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin, member.ID: roleOperator}, userRoles(t, tn.Admin, folder))
		require.Equal(t, folder.Name, folderName(t, member, folder))
	})

	t.Run("should report an expiry an hour out when a member is added for 1h", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productMember)
		before := time.Now()

		// Action
		res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, member.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRoleConnector, Expiry: new("1h")})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		list, err := tn.Admin.API.ListPamFolderMembersWithResponse(t.Context(), folder.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, list)
		var expiresAt *time.Time
		for _, m := range list.JSON200.Members {
			if *m.UserId == member.ID {
				expiresAt = m.ExpiresAt
			}
		}
		require.NotNil(t, expiresAt)
		require.WithinDuration(t, before.Add(time.Hour), *expiresAt, time.Minute)
	})

	t.Run("should take away folder access once a temporary membership expires and let the member be added again", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productMember)
		res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, member.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRoleConnector, Expiry: new("1s")})
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		wait.Until(t, "the expired member to be refused the folder", func() bool {
			got, err := member.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)
			return err == nil && got.StatusCode() == http.StatusForbidden
		})

		// Action
		again, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, member.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRoleOperator})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, again)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin, member.ID: roleOperator}, userRoles(t, tn.Admin, folder))
		require.Equal(t, folder.Name, folderName(t, member, folder))
	})

	t.Run("should refuse an expiry that is not a duration and add nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productMember)

		// Action
		res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, member.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRoleConnector, Expiry: new("soon")})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "Invalid expiry duration 'soon'", res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should refuse a role PAM does not define and add nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productMember)

		// Action
		res, err := tn.Admin.API.AddPamFolderUserMemberWithBodyWithResponse(t.Context(), folder.ID, member.ID,
			"application/json", pam.JSONBody(t, map[string]any{"role": "owner"}))

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should refuse a user who is not a PAM product member and add nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		stranger := tn.NewUser(t)

		// Action
		res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, stranger.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "Must be a PAM product member first", res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should refuse a user from another organization and add nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		other := h.NewTenant(t)
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)

		// Action
		res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, other.Admin.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "User must be an active member of this organization", res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should refuse adding a member twice and keep the first role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, member, roleAuditor)

		// Action
		res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, member.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRoleAdmin})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "User is already a member of this folder", res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin, member.ID: roleAuditor}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should refuse a connector adding members and add nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		connector := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, connector, roleConnector)
		member := newPamUser(t, tn, productMember)

		// Action
		res, err := connector.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, member.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You are not allowed to manage-members on pam-resource", res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin, connector.ID: roleConnector}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should change a member's role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, member, roleConnector)

		// Action
		res, err := tn.Admin.API.UpdatePamFolderUserMemberRoleWithResponse(t.Context(), folder.ID, member.ID,
			api.UpdatePamFolderUserMemberRoleJSONRequestBody{Role: api.UpdatePamFolderUserMemberRoleJSONBodyRoleAuditor})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin, member.ID: roleAuditor}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should let a member promoted to admin manage the folder's members", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, member, roleConnector)

		// Action
		res, err := tn.Admin.API.UpdatePamFolderUserMemberRoleWithResponse(t.Context(), folder.ID, member.ID,
			api.UpdatePamFolderUserMemberRoleJSONRequestBody{Role: api.UpdatePamFolderUserMemberRoleJSONBodyRoleAdmin})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin, member.ID: roleAdmin}, userRoles(t, member, folder))
	})

	t.Run("should refuse a member changing their own role and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)

		// Action
		res, err := tn.Admin.API.UpdatePamFolderUserMemberRoleWithResponse(t.Context(), folder.ID, tn.Admin.ID,
			api.UpdatePamFolderUserMemberRoleJSONRequestBody{Role: api.UpdatePamFolderUserMemberRoleJSONBodyRoleAuditor})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You cannot modify your own membership", res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should not find a role change for a user who is not a member", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		outsider := newPamUser(t, tn, productMember)

		// Action
		res, err := tn.Admin.API.UpdatePamFolderUserMemberRoleWithResponse(t.Context(), folder.ID, outsider.ID,
			api.UpdatePamFolderUserMemberRoleJSONRequestBody{Role: api.UpdatePamFolderUserMemberRoleJSONBodyRoleAuditor})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, "User is not a member of this folder", res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should remove a member and take away their access to the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		member := newPamUser(t, tn, productMember)
		grant(t, tn.Admin, folder, member, roleConnector)

		// Action
		res, err := tn.Admin.API.RemovePamFolderUserMemberWithResponse(t.Context(), folder.ID, member.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
		got, err := member.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, got)
	})

	t.Run("should refuse a member removing themselves and keep them", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)

		// Action
		res, err := tn.Admin.API.RemovePamFolderUserMemberWithResponse(t.Context(), folder.ID, tn.Admin.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusForbidden, "You cannot modify your own membership", res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
	})

	t.Run("should not find a removal for a user who is not a member", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		outsider := newPamUser(t, tn, productMember)

		// Action
		res, err := tn.Admin.API.RemovePamFolderUserMemberWithResponse(t.Context(), folder.ID, outsider.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusNotFound, "User is not a member of this folder", res)
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
	})
}

func TestPamFolderMembership_Group(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should give the group's users the folder role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		user := newPamUser(t, tn, productMember)
		group := fixture.NewGroup(t, tn)
		group.AddUser(t, user)
		joinPamGroup(t, tn, group)

		// Action
		res, err := tn.Admin.API.AddPamFolderGroupMemberWithResponse(t.Context(), folder.ID, group.ID,
			api.AddPamFolderGroupMemberJSONRequestBody{Role: api.AddPamFolderGroupMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[uuid.UUID]string{group.ID: roleConnector}, groupRoles(t, tn.Admin, folder))
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
		require.Equal(t, folder.Name, folderName(t, user, folder))
	})

	t.Run("should refuse a group that is not a PAM product member and add nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		group := fixture.NewGroup(t, tn)

		// Action
		res, err := tn.Admin.API.AddPamFolderGroupMemberWithResponse(t.Context(), folder.ID, group.ID,
			api.AddPamFolderGroupMemberJSONRequestBody{Role: api.AddPamFolderGroupMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "Must be a PAM product member first", res)
		require.Empty(t, groupRoles(t, tn.Admin, folder))
	})

	t.Run("should refuse another organization's group and add nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		other := h.NewTenant(t)
		group := fixture.NewGroup(t, other)
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)

		// Action
		res, err := tn.Admin.API.AddPamFolderGroupMemberWithResponse(t.Context(), folder.ID, group.ID,
			api.AddPamFolderGroupMemberJSONRequestBody{Role: api.AddPamFolderGroupMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "Group does not belong to this organization", res)
		require.Empty(t, groupRoles(t, tn.Admin, folder))
	})

	t.Run("should change a group's role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		group := fixture.NewGroup(t, tn)
		joinPamGroup(t, tn, group)
		grantGroup(t, tn.Admin, folder, group, roleConnector)

		// Action
		res, err := tn.Admin.API.UpdatePamFolderGroupMemberRoleWithResponse(t.Context(), folder.ID, group.ID,
			api.UpdatePamFolderGroupMemberRoleJSONRequestBody{Role: api.UpdatePamFolderGroupMemberRoleJSONBodyRoleAuditor})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[uuid.UUID]string{group.ID: roleAuditor}, groupRoles(t, tn.Admin, folder))
	})

	t.Run("should remove a group and take away its users' access", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		user := newPamUser(t, tn, productMember)
		group := fixture.NewGroup(t, tn)
		group.AddUser(t, user)
		joinPamGroup(t, tn, group)
		grantGroup(t, tn.Admin, folder, group, roleConnector)

		// Action
		res, err := tn.Admin.API.RemovePamFolderGroupMemberWithResponse(t.Context(), folder.ID, group.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, groupRoles(t, tn.Admin, folder))
		got, err := user.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, got)
	})
}

func TestPamFolderMembership_Identity(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should let an identity member read the folder with its own token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		identity := newPamIdentity(t, tn)

		// Action
		res, err := tn.Admin.API.AddPamFolderIdentityMemberWithResponse(t.Context(), folder.ID, identity.ID,
			api.AddPamFolderIdentityMemberJSONRequestBody{Role: api.AddPamFolderIdentityMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[uuid.UUID]string{identity.ID: roleConnector}, identityRoles(t, tn.Admin, folder))
		require.Equal(t, map[uuid.UUID]string{tn.Admin.ID: roleAdmin}, userRoles(t, tn.Admin, folder))
		require.Equal(t, folder.Name, folderName(t, identity, folder))
	})

	t.Run("should refuse an identity that is not a PAM product member and add nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		identity := tn.NewMachineIdentity(t)

		// Action
		res, err := tn.Admin.API.AddPamFolderIdentityMemberWithResponse(t.Context(), folder.ID, identity.ID,
			api.AddPamFolderIdentityMemberJSONRequestBody{Role: api.AddPamFolderIdentityMemberJSONBodyRoleConnector})

		// Assert
		require.NoError(t, err)
		pam.RequireRefused(t, http.StatusBadRequest, "Must be a PAM product member first", res)
		require.Empty(t, identityRoles(t, tn.Admin, folder))
	})

	t.Run("should change an identity's role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		identity := newPamIdentity(t, tn)
		grant(t, tn.Admin, folder, identity, roleConnector)

		// Action
		res, err := tn.Admin.API.UpdatePamFolderIdentityMemberRoleWithResponse(t.Context(), folder.ID, identity.ID,
			api.UpdatePamFolderIdentityMemberRoleJSONRequestBody{Role: api.UpdatePamFolderIdentityMemberRoleJSONBodyRoleAuditor})

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[uuid.UUID]string{identity.ID: roleAuditor}, identityRoles(t, tn.Admin, folder))
	})

	t.Run("should remove an identity and take away its access", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)
		identity := newPamIdentity(t, tn)
		grant(t, tn.Admin, folder, identity, roleConnector)

		// Action
		res, err := tn.Admin.API.RemovePamFolderIdentityMemberWithResponse(t.Context(), folder.ID, identity.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, identityRoles(t, tn.Admin, folder))
		got, err := identity.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, got)
	})

	t.Run("should make an identity that is a product admin the admin of a folder it creates", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		identity := tn.NewMachineIdentity(t)
		joinPam(t, tn, identity, productAdmin)

		// Action
		folder := pam.NewFolder(t, tn, pam.As(identity))

		// Assert
		require.Equal(t, map[uuid.UUID]string{identity.ID: roleAdmin}, identityRoles(t, identity, folder))
		require.Empty(t, userRoles(t, identity, folder))
	})
}
