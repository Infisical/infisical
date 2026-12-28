package ldap_test

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/sso"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/harness/infisical"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

func TestLDAPEnforcement(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse enforcement when nobody has logged in with LDAP yet", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		configured(t, tn)

		// Action
		res := updateSsoSettings(t, tn, api.UpdateOrganizationSsoSettingsJSONRequestBody{AuthEnforced: new(true)})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Contains(t, apierr.Message(res.Body), "please log in via LDAP at least once")
		require.False(t, authEnforced(t, tn))
	})

	t.Run("should enable enforcement when an LDAP login has succeeded", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		d := configured(t, tn)
		signedUp(t, tn, d)

		// Action
		res := updateSsoSettings(t, tn, api.UpdateOrganizationSsoSettingsJSONRequestBody{
			AuthEnforced:         new(true),
			BypassOrgAuthEnabled: new(true),
		})

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.True(t, authEnforced(t, tn))
	})

	t.Run("should block org resources when a password session is used under enforcement", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		member := tn.NewUser(t)
		enforced(t, tn)

		// Action
		res, err := member.API.GetOrganizationByIdWithResponse(t.Context(), tn.OrgID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "Organization authentication is enforced")
	})

	t.Run("should allow org resources when the session came from LDAP", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		d := configured(t, tn)
		uid, password := signedUp(t, tn, d)
		sso.Enforce(t, tn)
		session := sso.Session(t, tn, login(t, tn, uid, password).HTTPResponse)

		// Action
		res, err := session.GetOrganizationByIdWithResponse(t.Context(), tn.OrgID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	})

	t.Run("should keep enforcement when the config is saved with the same values", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		d := enforced(t, tn)

		// Action
		res, err := tn.Admin.API.UpdateLdapConfigWithResponse(t.Context(), api.UpdateLdapConfigJSONRequestBody{
			BindPass:   new(d.BindPassword),
			SearchBase: new("ou=people," + d.BaseDN),
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.True(t, authEnforced(t, tn))
	})

	t.Run("should disable enforcement and require a new login when a connection setting changes", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		d := enforced(t, tn)
		configID := storedConfig(t, tn).JSON200.Id

		// Action
		res, err := tn.Admin.API.UpdateLdapConfigWithResponse(t.Context(), api.UpdateLdapConfigJSONRequestBody{
			SearchBase: new(d.BaseDN),
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.False(t, authEnforced(t, tn))
		event := fixture.RequireAuditedBy(t, tn, tn.Admin, "update-ldap-config", "ldapConfigId", configID)
		require.Equal(t, true, event["ssoEnforcementDisabled"])
		again := updateSsoSettings(t, tn, api.UpdateOrganizationSsoSettingsJSONRequestBody{AuthEnforced: new(true)})
		requireStatus(t, http.StatusBadRequest, again.StatusCode(), again.Body)
		require.Contains(t, apierr.Message(again.Body), "please log in via LDAP at least once")
	})

	t.Run("should disable enforcement when the config is deactivated", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		enforced(t, tn)

		// Action
		res, err := tn.Admin.API.UpdateLdapConfigWithResponse(t.Context(), api.UpdateLdapConfigJSONRequestBody{IsActive: new(false)})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.False(t, authEnforced(t, tn))
	})

	t.Run("should disable enforcement when the active config is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		enforced(t, tn)

		// Action
		res, err := tn.Admin.API.DeleteLdapConfigWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.False(t, authEnforced(t, tn))
	})

	t.Run("should refuse turning off enforcement when the actor cannot edit SSO settings", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		fixture.NewOrgRole(t, tn, "ldap-editor", fixture.Permission{Subject: "ldap", Action: []string{"read", "edit", "delete"}})
		editor := tn.NewMachineIdentity(t, harness.OrgRole("ldap-editor"))
		d := enforced(t, tn)

		// Action
		updated, err := editor.API.UpdateLdapConfigWithResponse(t.Context(), api.UpdateLdapConfigJSONRequestBody{
			SearchBase: new(d.BaseDN),
		})
		require.NoError(t, err)
		deleted, err := editor.API.DeleteLdapConfigWithResponse(t.Context())
		require.NoError(t, err)

		// Assert
		requireStatus(t, http.StatusForbidden, updated.StatusCode(), updated.Body)
		requireStatus(t, http.StatusForbidden, deleted.StatusCode(), deleted.Body)
		require.True(t, authEnforced(t, tn))
	})
}

func TestLDAPOrgAuthMethod(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should report ldap as the org's auth method while the config is active", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		configured(t, tn)

		// Action
		res, err := tn.Admin.API.ListOrganizationsWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		var method *string
		for _, org := range res.JSON200.Organizations {
			if org.Id == tn.OrgID {
				method = &org.OrgAuthMethod
			}
		}
		require.NotNil(t, method, "the org list does not include the tenant's org")
		require.Equal(t, "ldap", *method)
	})

	t.Run("should report ldap as the org's auth method in the list with sub-orgs", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		configured(t, tn)

		// Action
		res, err := tn.Admin.API.ListAccessibleOrganizationsWithSubOrgsWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		var method *string
		for _, org := range res.JSON200.Organizations {
			if org.Id == tn.OrgID {
				method = &org.OrgAuthMethod
			}
		}
		require.NotNil(t, method, "the org list does not include the tenant's org")
		require.Equal(t, "ldap", *method)
	})

	t.Run("should refuse SCIM when LDAP is the org's only active SSO method", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		configured(t, tn)

		// Action
		res, err := tn.Admin.API.UpdateOrganizationWithResponse(t.Context(), tn.OrgID.String(),
			api.UpdateOrganizationJSONRequestBody{ScimEnabled: new(true)})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Cannot enable SCIM when neither SAML or OIDC is configured.", apierr.Message(res.Body))
	})

	t.Run("should send the org SSO redirect to the LDAP login page", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		configured(t, tn)
		browser := tn.Anonymous(t, infisical.NoRedirects())

		// Action
		res, err := browser.RedirectOrgSSOWithResponse(t.Context(), tn.OrgSlug, nil)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusFound, res.StatusCode(), res.Body)
		forwarded, err := url.Parse(res.HTTPResponse.Header.Get("Location"))
		require.NoError(t, err)
		require.Equal(t, "/login/ldap", forwarded.Path)
		require.Equal(t, tn.OrgSlug, forwarded.Query().Get("organizationSlug"))
	})
}

// signedUp adds a directory person, logs them in through LDAP and completes their
// signup, leaving an accepted member. The login also records the config's lastUsed.
func signedUp(t *testing.T, tn *harness.Tenant, d *directory) (string, string) {
	t.Helper()
	uid, password, email := d.person(t, tn.Email("ldap-"+id.Short()))
	token := next(t, login(t, tn, uid, password)).Query().Get("token")
	res := completeSignup(t, tn, token, sso.VerificationCode(t, tn, email))
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return uid, password
}

// enforced gives the tenant an active LDAP config that someone has logged in with, then
// enforces SSO with admin bypass on.
func enforced(t *testing.T, tn *harness.Tenant) *directory {
	t.Helper()
	d := configured(t, tn)
	signedUp(t, tn, d)
	sso.Enforce(t, tn)
	return d
}

func updateSsoSettings(t *testing.T, tn *harness.Tenant, body api.UpdateOrganizationSsoSettingsJSONRequestBody) *api.UpdateOrganizationSsoSettingsResponse {
	t.Helper()
	res, err := tn.Admin.API.UpdateOrganizationSsoSettingsWithResponse(t.Context(), body)
	require.NoError(t, err)
	return res
}

func authEnforced(t *testing.T, tn *harness.Tenant) bool {
	t.Helper()
	res, err := tn.Admin.API.GetOrganizationByIdWithResponse(t.Context(), tn.OrgID.String())
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return res.JSON200.Organization.AuthEnforced != nil && *res.JSON200.Organization.AuthEnforced
}
