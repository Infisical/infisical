package models_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/signin/models"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const orgID = "org-1"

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
