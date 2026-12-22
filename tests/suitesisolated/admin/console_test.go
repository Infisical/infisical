package admin_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/harness/infisical"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"github.com/stretchr/testify/require"
)

const notInstanceAdmin = "Requires elevated super admin privileges"

func TestAdminConsole_Access(t *testing.T) {
	h := harness.From(t)

	t.Run("should refuse an org admin who is not an instance admin and create nothing", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		name := "refused-" + id.Short()

		// Action
		res, err := tn.Admin.API.CreateAdminOrganizationWithResponse(t.Context(), api.CreateAdminOrganizationJSONRequestBody{
			Name:              name,
			InviteAdminEmails: []openapi_types.Email{openapi_types.Email(tn.Email("owner"))},
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Equal(t, notInstanceAdmin, apierr.Message(res.Body))
		require.Empty(t, adminOrgs(t, h, name))
	})

	t.Run("should refuse an org admin reading the instance's organizations, identities and integrations", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)

		// Action
		orgs, err := tn.Admin.API.ListAdminOrganizationsWithResponse(t.Context(), &api.ListAdminOrganizationsParams{})
		require.NoError(t, err)
		identities, err := tn.Admin.API.ListAdminIdentitiesWithResponse(t.Context(), &api.ListAdminIdentitiesParams{})
		require.NoError(t, err)
		integrations, err := tn.Admin.API.GetAdminIntegrationsWithResponse(t.Context())
		require.NoError(t, err)

		// Assert
		requireStatus(t, http.StatusForbidden, orgs.StatusCode(), orgs.Body)
		requireStatus(t, http.StatusForbidden, identities.StatusCode(), identities.Body)
		requireStatus(t, http.StatusForbidden, integrations.StatusCode(), integrations.Body)
	})
}

func TestAdminSetup_Repeat(t *testing.T) {
	h := harness.From(t)

	t.Run("should refuse an admin signup on an instance that is already set up and create no user", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		addr := tn.Email("second-admin")

		// Action
		res, err := tn.Anonymous(t).AdminSignUpWithResponse(t.Context(), api.AdminSignUpJSONRequestBody{
			Email: openapi_types.Email(addr), Password: harness.UserPassword, FirstName: "Second",
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Admin account has already been set up", apierr.Message(res.Body))
		require.Empty(t, adminUserIDs(t, h, addr))
	})

	t.Run("should refuse a second bootstrap and create no user", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		addr := tn.Email("second-root")

		// Action
		res, err := tn.Anonymous(t).AdminBootstrapWithResponse(t.Context(), api.AdminBootstrapJSONRequestBody{
			Email: openapi_types.Email(addr), Password: harness.UserPassword, Organization: "second-root",
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Instance has already been set up", apierr.Message(res.Body))
		require.Empty(t, adminUserIDs(t, h, addr))
	})
}

func TestAdminConfig_Lockout(t *testing.T) {
	h := harness.From(t)

	t.Run("should refuse a user admin switching off the only method they sign in with and keep the config", func(t *testing.T) {
		// Setup
		root := rootUser(t, h)
		res, err := root.API.UpdateUserAuthMethodsWithResponse(t.Context(), api.UpdateUserAuthMethodsJSONRequestBody{
			AuthMethods: []api.UpdateUserAuthMethodsJSONBodyAuthMethods{api.UpdateUserAuthMethodsJSONBodyAuthMethodsEmail},
		})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		before := config(t, root.API)

		// Action
		methods := []api.UpdateAdminConfigJSONBodyEnabledLoginMethods{api.UpdateAdminConfigJSONBodyEnabledLoginMethodsGoogle}
		update, err := root.API.UpdateAdminConfigWithResponse(t.Context(), api.UpdateAdminConfigJSONRequestBody{EnabledLoginMethods: &methods})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, update.StatusCode(), update.Body)
		require.Equal(t, "You must configure at least one auth method to prevent account lockout", apierr.Message(update.Body))
		require.Equal(t, before["enabledLoginMethods"], config(t, root.API)["enabledLoginMethods"])
	})
}

func TestAdminOrganizations_Create(t *testing.T) {
	h := harness.From(t)

	t.Run("should refuse on Infisical Cloud and create no org", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		name := "cloud-" + id.Short()

		// Action
		res, err := h.InstanceAdmin(t).API.CreateAdminOrganizationWithResponse(t.Context(), api.CreateAdminOrganizationJSONRequestBody{
			Name:              name,
			InviteAdminEmails: []openapi_types.Email{openapi_types.Email(tn.Email("owner"))},
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "This endpoint is not supported for cloud instances", apierr.Message(res.Body))
		require.Empty(t, adminOrgs(t, h, name))
	})
}

func TestAdminOrganizations_Join(t *testing.T) {
	h := harness.From(t)

	t.Run("should make a user instance admin an admin of the org they join, then refuse a second join", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		root := rootUser(t, h)

		// Action
		first, err := root.API.JoinAdminOrganizationWithResponse(t.Context(), tn.OrgID.String())
		require.NoError(t, err)
		second, err := root.API.JoinAdminOrganizationWithResponse(t.Context(), tn.OrgID.String())
		require.NoError(t, err)

		// Assert
		requireStatus(t, http.StatusOK, first.StatusCode(), first.Body)
		m := fixture.MembershipOf(t, tn, infisical.RootEmail)
		require.NotNil(t, m)
		require.Equal(t, "admin", m.Role)
		require.Equal(t, "accepted", m.Status)
		requireStatus(t, http.StatusBadRequest, second.StatusCode(), second.Body)
		require.Equal(t, "You are already a part of the organization with ID "+tn.OrgID.String(), apierr.Message(second.Body))
	})

	t.Run("should refuse joining an org that does not exist", func(t *testing.T) {
		// Setup
		root := rootUser(t, h)
		missing := uuid.NewString()

		// Action
		res, err := root.API.JoinAdminOrganizationWithResponse(t.Context(), missing)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, `Could not organization with ID "`+missing+`"`, apierr.Message(res.Body))
	})

	t.Run("should refuse the machine identity instance admin, which has no user to add", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := h.InstanceAdmin(t).API.JoinAdminOrganizationWithResponse(t.Context(), tn.OrgID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Nil(t, fixture.MembershipOf(t, tn, infisical.RootEmail))
	})
}

func TestAdminOrganizations_RemoveMember(t *testing.T) {
	h := harness.From(t)

	t.Run("should remove the member from the org", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		member := tn.NewUser(t, harness.OrgRole("member"))
		m := fixture.MembershipOf(t, tn, member.Email)

		// Action
		res, err := h.InstanceAdmin(t).API.DeleteAdminOrganizationMembershipWithResponse(t.Context(), tn.OrgID.String(), m.ID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, "member", res.JSON200.OrganizationMembership.Role)
		require.Nil(t, fixture.MembershipOf(t, tn, member.Email))
	})

	t.Run("should remove a machine identity's membership from the org", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		identity := tn.NewMachineIdentity(t, harness.OrgRole("member"))
		m, err := tn.Admin.API.GetOrganizationIdentityMembershipByIdWithResponse(t.Context(), identity.ID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, m.StatusCode(), m.Body)

		// Action
		res, err := rootUser(t, h).API.DeleteAdminOrganizationMembershipWithResponse(t.Context(), tn.OrgID.String(), m.JSON200.IdentityMembership.Id)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, "member", res.JSON200.OrganizationMembership.Role)
		after, err := tn.Admin.API.GetOrganizationIdentityMembershipByIdWithResponse(t.Context(), identity.ID)
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, after.StatusCode(), after.Body)
	})

	t.Run("should refuse a user instance admin removing their own membership and keep it", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		root := rootUser(t, h)
		joined, err := root.API.JoinAdminOrganizationWithResponse(t.Context(), tn.OrgID.String())
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, joined.StatusCode(), joined.Body)
		own := fixture.MembershipOf(t, tn, infisical.RootEmail)

		// Action
		res, err := root.API.DeleteAdminOrganizationMembershipWithResponse(t.Context(), tn.OrgID.String(), own.ID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "You cannot remove yourself from the organization from the instance management panel.", apierr.Message(res.Body))
		require.NotNil(t, fixture.MembershipOf(t, tn, infisical.RootEmail))
	})

	t.Run("should answer not found for a membership the org does not have", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := h.InstanceAdmin(t).API.DeleteAdminOrganizationMembershipWithResponse(t.Context(), tn.OrgID.String(), uuid.NewString())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "Membership role not found", apierr.Message(res.Body))
	})
}

func TestAdminUsers_BulkDelete(t *testing.T) {
	h := harness.From(t)

	t.Run("should delete every listed user and remove their memberships", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		a := tn.NewUser(t, harness.OrgRole("member"))
		b := tn.NewUser(t, harness.OrgRole("member"))

		// Action
		res, err := h.InstanceAdmin(t).API.DeleteAdminUsersWithResponse(t.Context(), api.DeleteAdminUsersJSONRequestBody{
			UserIds: []string{a.ID.String(), b.ID.String()},
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Nil(t, fixture.MembershipOf(t, tn, a.Email))
		require.Nil(t, fixture.MembershipOf(t, tn, b.Email))
	})

	t.Run("should refuse a list that holds the only server admin and delete none of it", func(t *testing.T) {
		// Setup
		admin := h.InstanceAdmin(t)
		tn := h.NewTenant(t)
		member := tn.NewUser(t, harness.OrgRole("member"))
		root := serverAdminUserIDs(t, admin.API)
		require.Len(t, root, 1)

		// Action
		res, err := admin.API.DeleteAdminUsersWithResponse(t.Context(), api.DeleteAdminUsersJSONRequestBody{
			UserIds: []string{member.ID.String(), root[0]},
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.NotNil(t, fixture.MembershipOf(t, tn, member.Email))
		require.Equal(t, root, serverAdminUserIDs(t, admin.API))
	})
}

func TestAdminIdentities_List(t *testing.T) {
	h := harness.From(t)

	t.Run("should mark the bootstrap identity as an instance admin and a tenant's identity as not", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		name := "listed-" + id.Short()
		tn.NewMachineIdentity(t, harness.WithName(name), harness.OrgRole("member"))

		// Action
		bootstrap := adminIdentities(t, h, "Instance Admin Identity")
		tenant := adminIdentities(t, h, name)

		// Assert
		require.Equal(t, map[string]bool{"Instance Admin Identity": true}, bootstrap)
		require.Equal(t, map[string]bool{name: false}, tenant)
	})
}

func TestAdminIdentities_RevokeAdminAccess(t *testing.T) {
	h := harness.From(t)

	t.Run("should refuse an identity that is not an instance admin", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		identity := tn.NewMachineIdentity(t, harness.OrgRole("member"))

		// Action
		res, err := h.InstanceAdmin(t).API.RevokeIdentitySuperAdminAccessWithResponse(t.Context(), identity.ID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, map[string]bool{"Instance Admin Identity": true}, adminIdentities(t, h, "Instance Admin Identity"))
	})

	t.Run("should answer not found for an identity that does not exist", func(t *testing.T) {
		// Setup
		admin := h.InstanceAdmin(t)

		// Action
		res, err := admin.API.RevokeIdentitySuperAdminAccessWithResponse(t.Context(), uuid.NewString())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "Identity not found", apierr.Message(res.Body))
	})
}

func TestAdminEmailDomains(t *testing.T) {
	h := harness.From(t)

	t.Run("should assign a domain to the org, list it, and drop it from the list once deleted", func(t *testing.T) {
		// Setup
		admin := h.InstanceAdmin(t)
		tn := h.NewTenant(t)
		domain := id.Short() + ".assigned.test"

		// Action
		created, err := admin.API.CreateAdminEmailDomainWithResponse(t.Context(), api.CreateAdminEmailDomainJSONRequestBody{
			OrgId: tn.OrgID, Domain: domain,
		})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, created.StatusCode(), created.Body)
		listed := adminEmailDomains(t, h, domain)
		deleted, err := admin.API.DeleteAdminEmailDomainWithResponse(t.Context(), created.JSON200.EmailDomain.Id)
		require.NoError(t, err)

		// Assert
		require.Equal(t, map[string]uuid.UUID{domain: tn.OrgID}, listed)
		requireStatus(t, http.StatusOK, deleted.StatusCode(), deleted.Body)
		require.Empty(t, adminEmailDomains(t, h, domain))
	})

	t.Run("should answer not found for an org that does not exist and assign nothing", func(t *testing.T) {
		// Setup
		missing := uuid.New()
		domain := id.Short() + ".unassigned.test"

		// Action
		res, err := h.InstanceAdmin(t).API.CreateAdminEmailDomainWithResponse(t.Context(), api.CreateAdminEmailDomainJSONRequestBody{
			OrgId: missing, Domain: domain,
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "Organization with ID '"+missing.String()+"' not found", apierr.Message(res.Body))
		require.Empty(t, adminEmailDomains(t, h, domain))
	})
}

func TestAdminCache_Invalidate(t *testing.T) {
	h := harness.From(t)

	t.Run("should run the invalidation and report it finished", func(t *testing.T) {
		// Setup
		admin := h.InstanceAdmin(t)
		project := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		// The job pauses for over a second after deleting keys, so with a cached read its running state can be polled.
		secretmanager.CreateSecret(t, project, "dev", "CACHED", "value")
		secretmanager.ListSecrets(t, project, "dev")

		// Action
		res, err := admin.API.InvalidateAdminCacheWithResponse(t.Context(), api.InvalidateAdminCacheJSONRequestBody{
			Type: api.InvalidateAdminCacheJSONBodyTypeSecrets,
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, "Cache invalidation job started", res.JSON200.Message)
		wait.Until(t, "the cache invalidation to start", func() bool {
			status, err := admin.API.GetAdminCacheInvalidationStatusWithResponse(t.Context())
			return err == nil && status.JSON200 != nil && status.JSON200.Invalidating
		})
		wait.Until(t, "the cache invalidation to finish", func() bool {
			status, err := admin.API.GetAdminCacheInvalidationStatusWithResponse(t.Context())
			return err == nil && status.JSON200 != nil && !status.JSON200.Invalidating
		})
	})
}

func TestAdminEncryptionStrategy_Update(t *testing.T) {
	h := harness.From(t)

	t.Run("should refuse when the instance plan does not include HSM", func(t *testing.T) {
		// Setup
		admin := h.InstanceAdmin(t)

		// Action
		res, err := admin.API.UpdateAdminEncryptionStrategyWithResponse(t.Context(), api.UpdateAdminEncryptionStrategyJSONRequestBody{
			Strategy: api.UpdateAdminEncryptionStrategyJSONBodyStrategySOFTWARE,
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Failed to update encryption strategy due to plan restriction. Upgrade to Infisical's Enterprise plan.", apierr.Message(res.Body))
	})
}

type adminOrg struct {
	Name string `json:"name"`
}

// adminOrgs is the instance admin's organization list, narrowed to an exact name.
func adminOrgs(t *testing.T, h *harness.Stack, name string) []adminOrg {
	t.Helper()
	res, err := h.InstanceAdmin(t).API.ListAdminOrganizationsWithResponse(t.Context(), &api.ListAdminOrganizationsParams{SearchTerm: &name})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	var body struct {
		Organizations []adminOrg `json:"organizations"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	var out []adminOrg
	for _, o := range body.Organizations {
		if o.Name == name {
			out = append(out, o)
		}
	}
	return out
}

func adminUserIDs(t *testing.T, h *harness.Stack, email string) []string {
	t.Helper()
	res, err := h.InstanceAdmin(t).API.ListAdminUsersWithResponse(t.Context(), &api.ListAdminUsersParams{SearchTerm: &email})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	var ids []string
	for _, u := range res.JSON200.Users {
		ids = append(ids, u.Id.String())
	}
	return ids
}

// adminIdentities maps each identity matching the search to whether it is an instance admin.
func adminIdentities(t *testing.T, h *harness.Stack, search string) map[string]bool {
	t.Helper()
	res, err := h.InstanceAdmin(t).API.ListAdminIdentitiesWithResponse(t.Context(), &api.ListAdminIdentitiesParams{SearchTerm: &search})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	out := map[string]bool{}
	for _, i := range res.JSON200.Identities {
		out[i.Name] = i.IsInstanceAdmin
	}
	return out
}

func adminEmailDomains(t *testing.T, h *harness.Stack, search string) map[string]uuid.UUID {
	t.Helper()
	res, err := h.InstanceAdmin(t).API.ListAdminEmailDomainsWithResponse(t.Context(), &api.ListAdminEmailDomainsParams{SearchTerm: &search})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	out := map[string]uuid.UUID{}
	for _, d := range res.JSON200.EmailDomains {
		out[d.Domain] = d.OrgId
	}
	return out
}
