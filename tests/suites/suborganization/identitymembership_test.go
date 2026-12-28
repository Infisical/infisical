package suborganization_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// subOrgManager is a root machine identity with the given roles in the root org and the
// sub-org, logged into the sub-org, the way the Terraform provider calls the API.
func subOrgManager(t *testing.T, tn *harness.Tenant, sub *fixture.SubOrg, rootRole, subRole string) *api.ClientWithResponses {
	t.Helper()
	manager := newUniversalAuthWithRootRole(t, tn, rootRole)
	sub.LinkIdentity(t, manager.IdentityID, subRole)
	login := manager.login(t, tn, sub.Slug)
	require.NotNilf(t, login.JSON200, "logging the manager into %s returned %d: %s", sub.Slug, login.StatusCode(), apierr.Body(login.Body))
	return tn.Client(t, login.JSON200.AccessToken)
}

func identityMembershipRoles(t *testing.T, client *api.ClientWithResponses, identityID uuid.UUID) []string {
	t.Helper()
	res, err := client.GetOrganizationIdentityMembershipByIdWithResponse(t.Context(), identityID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the membership of %s returned %d: %s", identityID, res.StatusCode(), apierr.Body(res.Body))
	out := []string{}
	for _, r := range res.JSON200.IdentityMembership.Roles {
		out = append(out, r.Role)
	}
	return out
}

func TestSubOrgIdentityMembership_MachineIdentity(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should let a machine identity link a root identity into its sub-org", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		manager := subOrgManager(t, tn, sub, "admin", "admin")
		target := newUniversalAuth(t, tn)

		// Action
		res, err := manager.CreateOrganizationIdentityMembershipWithBodyWithResponse(t.Context(), target.IdentityID,
			"application/json", jsonBody(t, map[string]any{"roles": []map[string]any{permanent("member")}}))

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "answered %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, target.IdentityID, res.JSON200.IdentityMembership.IdentityId)
		require.Equal(t, sub.ID.String(), res.JSON200.IdentityMembership.OrgId)
		require.Equal(t, []string{"member"}, identityMembershipRoles(t, sub.Admin.API, target.IdentityID))
	})

	t.Run("should read a linked identity with its roles and the root org as its owner", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		manager := subOrgManager(t, tn, sub, "admin", "admin")
		target := newUniversalAuth(t, tn)
		sub.LinkIdentity(t, target.IdentityID, "member")

		// Action
		res, err := manager.GetOrganizationIdentityMembershipByIdWithResponse(t.Context(), target.IdentityID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "answered %d: %s", res.StatusCode(), apierr.Body(res.Body))
		membership := res.JSON200.IdentityMembership
		require.Equal(t, target.IdentityID, membership.Identity.Id)
		require.Equal(t, tn.OrgID.String(), membership.Identity.OrgId)
		require.NotNil(t, membership.Identity.ActiveLockoutAuthMethods)
		require.Len(t, membership.Roles, 1)
		require.Equal(t, "member", membership.Roles[0].Role)
	})

	t.Run("should list a linked identity the same way it reads one", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		manager := subOrgManager(t, tn, sub, "admin", "admin")
		target := newUniversalAuth(t, tn)
		sub.LinkIdentity(t, target.IdentityID, "member")

		// Action
		res, err := manager.ListOrganizationIdentityMembershipsWithResponse(t.Context(), nil)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "answered %d: %s", res.StatusCode(), apierr.Body(res.Body))
		found := false
		for _, m := range res.JSON200.IdentityMemberships {
			if m.Identity.Id != target.IdentityID {
				continue
			}
			found = true
			require.Equal(t, tn.OrgID.String(), m.Identity.OrgId)
			require.NotNil(t, m.Identity.ActiveLockoutAuthMethods)
			require.Len(t, m.Roles, 1)
			require.Equal(t, "member", m.Roles[0].Role)
		}
		require.Truef(t, found, "identity %s is not in the list", target.IdentityID)
	})

	t.Run("should let a machine identity replace a linked identity's roles, including a temporary one", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		manager := subOrgManager(t, tn, sub, "admin", "admin")
		target := newUniversalAuth(t, tn)
		sub.LinkIdentity(t, target.IdentityID, "member")
		temporary := map[string]any{
			"role":                     "admin",
			"isTemporary":              true,
			"temporaryMode":            "relative",
			"temporaryRange":           "1h",
			"temporaryAccessStartTime": time.Now().UTC().Format(time.RFC3339),
		}

		// Action
		res, err := manager.UpdateOrganizationIdentityMembershipWithBodyWithResponse(t.Context(), target.IdentityID,
			"application/json", jsonBody(t, map[string]any{"roles": []map[string]any{permanent("no-access"), temporary}}))

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "answered %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, target.IdentityID, res.JSON200.IdentityMembership.IdentityId)
		require.Equal(t, sub.ID.String(), res.JSON200.IdentityMembership.OrgId)
		require.ElementsMatch(t, []string{"no-access", "admin"}, identityMembershipRoles(t, sub.Admin.API, target.IdentityID))
	})

	t.Run("should let a machine identity unlink a linked identity", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		manager := subOrgManager(t, tn, sub, "admin", "admin")
		target := newUniversalAuth(t, tn)
		sub.LinkIdentity(t, target.IdentityID, "member")

		// Action
		res, err := manager.DeleteOrganizationIdentityMembershipWithResponse(t.Context(), target.IdentityID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "answered %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, target.IdentityID, res.JSON200.IdentityMembership.IdentityId)
		read, err := sub.Admin.API.GetOrganizationIdentityMembershipByIdWithResponse(t.Context(), target.IdentityID)
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, read.StatusCode(), read.Body)
	})
}

func TestSubOrgIdentityMembership_Refusals(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should answer 404 reading an identity that is not linked", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		target := newUniversalAuth(t, tn)

		// Action
		res, err := sub.Admin.API.GetOrganizationIdentityMembershipByIdWithResponse(t.Context(), target.IdentityID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
	})

	t.Run("should refuse a machine identity without identity create in the sub-org linking an identity, and link nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		caller := subOrgManager(t, tn, sub, "admin", "no-access")
		target := newUniversalAuth(t, tn)

		// Action
		res, err := caller.CreateOrganizationIdentityMembershipWithBodyWithResponse(t.Context(), target.IdentityID,
			"application/json", jsonBody(t, map[string]any{"roles": []map[string]any{permanent("member")}}))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		read, err := sub.Admin.API.GetOrganizationIdentityMembershipByIdWithResponse(t.Context(), target.IdentityID)
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, read.StatusCode(), read.Body)
	})

	t.Run("should refuse a machine identity without link-identity on the root linking an identity, and link nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		caller := subOrgManager(t, tn, sub, "no-access", "admin")
		target := newUniversalAuth(t, tn)

		// Action
		res, err := caller.CreateOrganizationIdentityMembershipWithBodyWithResponse(t.Context(), target.IdentityID,
			"application/json", jsonBody(t, map[string]any{"roles": []map[string]any{permanent("member")}}))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "You are not allowed to link-identity on sub-organization")
		read, err := sub.Admin.API.GetOrganizationIdentityMembershipByIdWithResponse(t.Context(), target.IdentityID)
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, read.StatusCode(), read.Body)
	})

	t.Run("should refuse a machine identity without link-identity on the root changing a linked identity's roles, and change nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		caller := subOrgManager(t, tn, sub, "no-access", "admin")
		target := newUniversalAuth(t, tn)
		sub.LinkIdentity(t, target.IdentityID, "member")

		// Action
		res, err := caller.UpdateOrganizationIdentityMembershipWithBodyWithResponse(t.Context(), target.IdentityID,
			"application/json", jsonBody(t, map[string]any{"roles": []map[string]any{permanent("admin")}}))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "You are not allowed to link-identity on sub-organization")
		require.Equal(t, []string{"member"}, identityMembershipRoles(t, sub.Admin.API, target.IdentityID))
	})

	t.Run("should refuse a machine identity without link-identity on the root unlinking an identity, and keep the link", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		caller := subOrgManager(t, tn, sub, "no-access", "admin")
		target := newUniversalAuth(t, tn)
		sub.LinkIdentity(t, target.IdentityID, "member")

		// Action
		res, err := caller.DeleteOrganizationIdentityMembershipWithResponse(t.Context(), target.IdentityID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "You are not allowed to link-identity on sub-organization")
		require.Equal(t, []string{"member"}, identityMembershipRoles(t, sub.Admin.API, target.IdentityID))
	})

	t.Run("should refuse a machine identity without link-identity on the root changing a linked identity's role through the identity route, and change nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		caller := subOrgManager(t, tn, sub, "no-access", "admin")
		target := newUniversalAuth(t, tn)
		sub.LinkIdentity(t, target.IdentityID, "member")

		// Action
		res, err := caller.UpdateMachineIdentityWithResponse(t.Context(), target.IdentityID.String(),
			api.UpdateMachineIdentityJSONRequestBody{Role: new("admin")})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "You are not allowed to link-identity on sub-organization")
		require.Equal(t, []string{"member"}, identityMembershipRoles(t, sub.Admin.API, target.IdentityID))
	})

	t.Run("should refuse a machine identity without link-identity on the root unlinking an identity through the identity route, and keep the link", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		caller := subOrgManager(t, tn, sub, "no-access", "admin")
		target := newUniversalAuth(t, tn)
		sub.LinkIdentity(t, target.IdentityID, "member")

		// Action
		res, err := caller.DeleteMachineIdentityWithResponse(t.Context(), target.IdentityID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "You are not allowed to link-identity on sub-organization")
		require.Equal(t, []string{"member"}, identityMembershipRoles(t, sub.Admin.API, target.IdentityID))
	})

	t.Run("should let a custom root role link an identity once link-identity is added to it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		roleID := fixture.NewOrgRole(t, tn, "identity-linker")
		caller := subOrgManager(t, tn, sub, "identity-linker", "admin")
		target := newUniversalAuth(t, tn)
		link := func() *api.CreateOrganizationIdentityMembershipResponse {
			res, err := caller.CreateOrganizationIdentityMembershipWithBodyWithResponse(t.Context(), target.IdentityID,
				"application/json", jsonBody(t, map[string]any{"roles": []map[string]any{permanent("member")}}))
			require.NoError(t, err)
			return res
		}
		refused := link()
		requireStatus(t, http.StatusForbidden, refused.StatusCode(), refused.Body)

		// Action
		updated, err := tn.Admin.API.UpdateOrganizationRoleWithBodyWithResponse(t.Context(), roleID, "application/json",
			jsonBody(t, map[string]any{"permissions": []fixture.Permission{{Subject: "sub-organization", Action: []string{"link-identity"}}}}))
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, updated.StatusCode(), updated.Body)
		res := link()

		// Assert
		require.NotNilf(t, res.JSON200, "answered %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, []string{"member"}, identityMembershipRoles(t, sub.Admin.API, target.IdentityID))
	})

	t.Run("should answer 404 unlinking a root identity that is not linked", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		target := newUniversalAuth(t, tn)

		// Action
		res, err := sub.Admin.API.DeleteOrganizationIdentityMembershipWithResponse(t.Context(), target.IdentityID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
	})

	t.Run("should answer 404 unlinking a machine identity that doesn't exist", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)

		// Action
		res, err := sub.Admin.API.DeleteOrganizationIdentityMembershipWithResponse(t.Context(), uuid.New())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
	})

	t.Run("should refuse a link with an empty role and link nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		sub := fixture.NewSubOrg(t, tn)
		target := newUniversalAuth(t, tn)

		// Action
		res, err := sub.Admin.API.CreateOrganizationIdentityMembershipWithBodyWithResponse(t.Context(), target.IdentityID,
			"application/json", jsonBody(t, map[string]any{"roles": []map[string]any{permanent("  ")}}))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusUnprocessableEntity, res.StatusCode(), res.Body)
		read, err := sub.Admin.API.GetOrganizationIdentityMembershipByIdWithResponse(t.Context(), target.IdentityID)
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, read.StatusCode(), read.Body)
	})
}
