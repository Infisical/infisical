package models_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/signin/models"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const orgID = "org-1"

func TestMfaPolicyAllowedMethods(t *testing.T) {
	t.Run("an enforcing organization lists its methods strongest first", func(t *testing.T) {
		policy := models.MfaPolicy{OrgID: orgID, EnforceMfa: true, AllowedMfaMethods: []string{"email", "webauthn", "totp"}}
		require.Equal(t, []models.MfaMethod{models.MfaMethodWebAuthn, models.MfaMethodTOTP, models.MfaMethodEmail},
			policy.AllowedMethodsFor(models.MfaUser{SelectedMfaMethod: "email"}))
	})
	t.Run("an enforcing organization that lists none accepts email", func(t *testing.T) {
		policy := models.MfaPolicy{OrgID: orgID, EnforceMfa: true}
		require.Equal(t, []models.MfaMethod{models.MfaMethodEmail}, policy.AllowedMethodsFor(models.MfaUser{SelectedMfaMethod: "totp"}))
	})
	t.Run("without enforcement the user's own method counts, email when none was chosen", func(t *testing.T) {
		policy := models.MfaPolicy{OrgID: orgID, AllowedMfaMethods: []string{"webauthn"}}
		require.Equal(t, []models.MfaMethod{models.MfaMethodTOTP},
			policy.AllowedMethodsFor(models.MfaUser{IsMfaEnabled: true, SelectedMfaMethod: "totp"}))
		require.Equal(t, []models.MfaMethod{models.MfaMethodEmail}, policy.AllowedMethodsFor(models.MfaUser{IsMfaEnabled: true}))
	})
}

func TestMfaPolicyRequiresChallenge(t *testing.T) {
	enforcing := models.MfaPolicy{OrgID: orgID, EnforceMfa: true, AllowedMfaMethods: []string{"totp"}}
	trusting := models.MfaPolicy{OrgID: orgID, EnforceMfa: true, SsoMfaTrust: "signal"}
	personal := models.MfaUser{IsMfaEnabled: true, SelectedMfaMethod: "totp"}
	cases := []struct {
		name      string
		policy    models.MfaPolicy
		user      models.MfaUser
		session   models.MfaSession
		challenge bool
		satisfied models.MfaSatisfiedBy
	}{
		{"nothing requires MFA", models.MfaPolicy{OrgID: orgID}, models.MfaUser{}, models.MfaSession{}, false, models.MfaNotRequired},
		{"the organization enforces MFA", enforcing, models.MfaUser{}, models.MfaSession{}, true, models.MfaSatisfiedByInfisical},
		{"the user turned MFA on", models.MfaPolicy{OrgID: orgID}, personal, models.MfaSession{}, true, models.MfaSatisfiedByInfisical},
		{
			"the session proved an allowed method", enforcing, models.MfaUser{},
			models.MfaSession{IsMfaVerified: true, MfaMethod: "totp"}, false, models.MfaSatisfiedByInfisical,
		},
		{
			"the session proved a method the organization does not accept", enforcing, models.MfaUser{},
			models.MfaSession{IsMfaVerified: true, MfaMethod: "email"}, true, models.MfaSatisfiedByInfisical,
		},
		{
			"the session moves to another organization", enforcing, models.MfaUser{},
			models.MfaSession{IsMfaVerified: true, MfaMethod: "totp", HasOrgChanged: true}, true, models.MfaSatisfiedByInfisical,
		},
		{
			"the identity provider vouched for MFA in this organization", trusting, models.MfaUser{},
			models.MfaSession{AuthMethod: usermodels.AuthMethodOktaSAML, IdpMfaOrgID: orgID}, false, models.MfaSatisfiedByIdp,
		},
		{
			"the identity provider vouched for another organization", trusting, models.MfaUser{},
			models.MfaSession{AuthMethod: usermodels.AuthMethodOIDC, IdpMfaOrgID: "org-2"}, true, models.MfaSatisfiedByInfisical,
		},
		{
			"an LDAP session carries no signal", trusting, models.MfaUser{},
			models.MfaSession{AuthMethod: usermodels.AuthMethodLDAP, IdpMfaOrgID: orgID}, true, models.MfaSatisfiedByInfisical,
		},
		{
			"the organization does not trust its identity provider", enforcing, models.MfaUser{},
			models.MfaSession{AuthMethod: usermodels.AuthMethodOIDC, IdpMfaOrgID: orgID}, true, models.MfaSatisfiedByInfisical,
		},
		{
			"personal MFA is not satisfied by the identity provider", models.MfaPolicy{OrgID: orgID, SsoMfaTrust: "signal"}, personal,
			models.MfaSession{AuthMethod: usermodels.AuthMethodOIDC, IdpMfaOrgID: orgID}, true, models.MfaSatisfiedByInfisical,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.challenge, tc.policy.RequiresChallenge(tc.user, tc.session))
			require.Equal(t, tc.satisfied, tc.policy.SatisfiedBy(tc.user, tc.session))
		})
	}
}

func TestSsoPolicyGoogleSso(t *testing.T) {
	enforced := models.SsoPolicy{RootOrgID: orgID, GoogleSsoAuthEnforced: true}
	withBypass := models.SsoPolicy{RootOrgID: orgID, GoogleSsoAuthEnforced: true, BypassOrgAuthEnabled: true}

	require.NoError(t, models.SsoPolicy{RootOrgID: orgID}.AssertGoogleSsoSatisfied(usermodels.AuthMethodEmail, false))
	require.NoError(t, enforced.AssertGoogleSsoSatisfied(usermodels.AuthMethodGoogle, false))
	require.NoError(t, withBypass.AssertGoogleSsoSatisfied(usermodels.AuthMethodEmail, true))
	require.False(t, enforced.NeedsGoogleSsoBypass(usermodels.AuthMethodEmail))
	require.True(t, withBypass.NeedsGoogleSsoBypass(usermodels.AuthMethodEmail))
	require.False(t, withBypass.NeedsGoogleSsoBypass(usermodels.AuthMethodGoogle))

	for _, refused := range []error{
		enforced.AssertGoogleSsoSatisfied(usermodels.AuthMethodEmail, true),
		withBypass.AssertGoogleSsoSatisfied(usermodels.AuthMethodEmail, false),
	} {
		var apiErr *errutil.Error
		require.ErrorAs(t, refused, &apiErr)
		require.Equal(t, 403, apiErr.Status)
		require.Equal(t, "Google SSO is enforced for this organization. Please use Google SSO to login.", apiErr.Message)
	}
}

func TestSsoPolicyIsBreakGlass(t *testing.T) {
	authEnforced := models.SsoPolicy{RootOrgID: orgID, AuthEnforced: true, BypassOrgAuthEnabled: true}
	googleEnforced := models.SsoPolicy{RootOrgID: orgID, GoogleSsoAuthEnforced: true, BypassOrgAuthEnabled: true}

	require.True(t, authEnforced.IsBreakGlass(usermodels.AuthMethodEmail, ""))
	require.True(t, authEnforced.IsBreakGlass(usermodels.AuthMethodOktaSAML, "org-2"), "another organization's SSO is a bypass")
	require.False(t, authEnforced.IsBreakGlass(usermodels.AuthMethodOktaSAML, orgID))
	require.False(t, authEnforced.IsBreakGlass(usermodels.AuthMethodOIDC, ""), "tokens without an issuer are judged on the method")
	require.False(t, authEnforced.IsBreakGlass(usermodels.AuthMethodGoogle, ""))
	require.True(t, googleEnforced.IsBreakGlass(usermodels.AuthMethodEmail, ""))
	require.False(t, googleEnforced.IsBreakGlass(usermodels.AuthMethodGoogle, ""))
	require.False(t, models.SsoPolicy{RootOrgID: orgID, AuthEnforced: true}.IsBreakGlass(usermodels.AuthMethodEmail, ""))
	require.False(t, models.SsoPolicy{RootOrgID: orgID, BypassOrgAuthEnabled: true}.IsBreakGlass(usermodels.AuthMethodEmail, ""))
}
