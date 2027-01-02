package models_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
)

const orgID = "org-1"

func TestMfaPolicyAllowedMethods(t *testing.T) {
	t.Run("an enforcing organization lists its methods strongest first", func(t *testing.T) {
		policy := models.Policy{OrgID: orgID, EnforceMfa: true, AllowedMfaMethods: []string{"email", "webauthn", "totp"}}
		require.Equal(t, []models.Method{models.MethodWebAuthn, models.MethodTOTP, models.MethodEmail},
			policy.AllowedMethodsFor(models.PolicyUser{SelectedMfaMethod: "email"}))
	})
	t.Run("an enforcing organization that lists none accepts email", func(t *testing.T) {
		policy := models.Policy{OrgID: orgID, EnforceMfa: true}
		require.Equal(t, []models.Method{models.MethodEmail}, policy.AllowedMethodsFor(models.PolicyUser{SelectedMfaMethod: "totp"}))
	})
	t.Run("without enforcement the user's own method counts, email when none was chosen", func(t *testing.T) {
		policy := models.Policy{OrgID: orgID, AllowedMfaMethods: []string{"webauthn"}}
		require.Equal(t, []models.Method{models.MethodTOTP},
			policy.AllowedMethodsFor(models.PolicyUser{IsMfaEnabled: true, SelectedMfaMethod: "totp"}))
		require.Equal(t, []models.Method{models.MethodEmail}, policy.AllowedMethodsFor(models.PolicyUser{IsMfaEnabled: true}))
	})
}

func TestMfaPolicyRequiresChallenge(t *testing.T) {
	enforcing := models.Policy{OrgID: orgID, EnforceMfa: true, AllowedMfaMethods: []string{"totp"}}
	trusting := models.Policy{OrgID: orgID, EnforceMfa: true, SsoMfaTrust: "signal"}
	personal := models.PolicyUser{IsMfaEnabled: true, SelectedMfaMethod: "totp"}
	cases := []struct {
		name      string
		policy    models.Policy
		user      models.PolicyUser
		session   models.SessionProof
		challenge bool
		satisfied models.SatisfiedBy
	}{
		{"nothing requires MFA", models.Policy{OrgID: orgID}, models.PolicyUser{}, models.SessionProof{}, false, models.NotRequired},
		{"the organization enforces MFA", enforcing, models.PolicyUser{}, models.SessionProof{}, true, models.SatisfiedByInfisical},
		{"the user turned MFA on", models.Policy{OrgID: orgID}, personal, models.SessionProof{}, true, models.SatisfiedByInfisical},
		{
			"the session proved an allowed method", enforcing, models.PolicyUser{},
			models.SessionProof{IsMfaVerified: true, MfaMethod: "totp"}, false, models.SatisfiedByInfisical,
		},
		{
			"the session proved a method the organization does not accept", enforcing, models.PolicyUser{},
			models.SessionProof{IsMfaVerified: true, MfaMethod: "email"}, true, models.SatisfiedByInfisical,
		},
		{
			"the session moves to another organization", enforcing, models.PolicyUser{},
			models.SessionProof{IsMfaVerified: true, MfaMethod: "totp", HasOrgChanged: true}, true, models.SatisfiedByInfisical,
		},
		{
			"the identity provider vouched for MFA in this organization", trusting, models.PolicyUser{},
			models.SessionProof{AuthMethod: usermodels.AuthMethodOktaSAML, IdpMfaOrgID: orgID}, false, models.SatisfiedByIdp,
		},
		{
			"the identity provider vouched for another organization", trusting, models.PolicyUser{},
			models.SessionProof{AuthMethod: usermodels.AuthMethodOIDC, IdpMfaOrgID: "org-2"}, true, models.SatisfiedByInfisical,
		},
		{
			"an LDAP session carries no signal", trusting, models.PolicyUser{},
			models.SessionProof{AuthMethod: usermodels.AuthMethodLDAP, IdpMfaOrgID: orgID}, true, models.SatisfiedByInfisical,
		},
		{
			"the organization does not trust its identity provider", enforcing, models.PolicyUser{},
			models.SessionProof{AuthMethod: usermodels.AuthMethodOIDC, IdpMfaOrgID: orgID}, true, models.SatisfiedByInfisical,
		},
		{
			"personal MFA is not satisfied by the identity provider", models.Policy{OrgID: orgID, SsoMfaTrust: "signal"}, personal,
			models.SessionProof{AuthMethod: usermodels.AuthMethodOIDC, IdpMfaOrgID: orgID}, true, models.SatisfiedByInfisical,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.challenge, tc.policy.RequiresChallenge(tc.user, tc.session))
			require.Equal(t, tc.satisfied, tc.policy.SatisfiedBy(tc.user, tc.session))
		})
	}
}
