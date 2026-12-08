package suborganization_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestSubOrgGroupMembership_Read(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should read a linked group's membership with its name and roles", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		group := fixture.NewGroup(t, tn)
		sub.LinkGroup(t, group, "member")

		// Action
		res, err := sub.Admin.API.GetOrganizationGroupMembershipWithResponse(t.Context(), group.ID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "answered %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, group.ID, res.JSON200.GroupMembership.GroupId)
		require.Equal(t, group.Name, res.JSON200.GroupMembership.Group.Name)
		require.Len(t, res.JSON200.GroupMembership.Roles, 1)
		require.Equal(t, "member", res.JSON200.GroupMembership.Roles[0].Role)
	})

	t.Run("should answer 404 reading a group that is not linked", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		group := fixture.NewGroup(t, tn)

		// Action
		res, err := sub.Admin.API.GetOrganizationGroupMembershipWithResponse(t.Context(), group.ID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "Group membership not found", apierr.Message(res.Body))
	})
}

func TestSubOrgGroupMembership_Update(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should replace a linked group's roles through its membership", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		group := fixture.NewGroup(t, tn)
		sub.LinkGroup(t, group, "member")

		// Action
		res, err := sub.Admin.API.UpdateOrganizationGroupMembershipWithBodyWithResponse(t.Context(), group.ID,
			"application/json", jsonBody(t, map[string]any{"roles": []map[string]any{permanent("admin")}}))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, "admin", groupRoleIn(t, sub.Admin.API, group.ID))
	})

	t.Run("should refuse updating a group that is not linked, and link nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		group := fixture.NewGroup(t, tn)

		// Action
		res, err := sub.Admin.API.UpdateOrganizationGroupMembershipWithBodyWithResponse(t.Context(), group.ID,
			"application/json", jsonBody(t, map[string]any{"roles": []map[string]any{permanent("admin")}}))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Group doesn't have membership", apierr.Message(res.Body))
		read, err := sub.Admin.API.GetOrganizationGroupMembershipWithResponse(t.Context(), group.ID)
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, read.StatusCode(), read.Body)
	})
}
