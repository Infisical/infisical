package machineidentity_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestAwsAuth_Login(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should issue a token for an allowed account and a principal ARN matching a glob", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		akid := fixture.AWSAccessKeyID()
		account := aws.AccountID(akid)
		identityID := fedNewIdentity(t, tn)
		fedAttachAws(t, tn, identityID, account, "arn:aws:iam::"+account+":user/*")

		// Action
		res := fedLoginAws(t, tn, identityID, fixture.SignedCallerIdentity(t, akid, "sts.amazonaws.com"))

		// Assert
		require.NotNilf(t, res.JSON200, "login returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		fedRequireTokenWorks(t, tn, res.JSON200.AccessToken)
	})

	t.Run("should refuse an account outside the allowlist and issue no token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		akid := fixture.AWSAccessKeyID()
		identityID := fedNewIdentity(t, tn)
		fedAttachAws(t, tn, identityID, fedOtherAccount(aws.AccountID(akid)), "")

		// Action
		res := fedLoginAws(t, tn, identityID, fixture.SignedCallerIdentity(t, akid, "sts.amazonaws.com"))

		// Assert
		fedRequireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
		require.Equal(t, "Access denied: AWS account ID not allowed.", apierr.Message(res.Body))
		fedRequireNeverLoggedIn(t, tn, identityID)
	})

	t.Run("should refuse a principal ARN outside the allowlist and issue no token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		akid := fixture.AWSAccessKeyID()
		account := aws.AccountID(akid)
		identityID := fedNewIdentity(t, tn)
		fedAttachAws(t, tn, identityID, account, "arn:aws:iam::"+account+":role/*")

		// Action
		res := fedLoginAws(t, tn, identityID, fixture.SignedCallerIdentity(t, akid, "sts.amazonaws.com"))

		// Assert
		fedRequireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
		require.Equal(t, "Access denied: AWS principal ARN not allowed. [principal-arn=arn:aws:iam::"+account+":user/infisical]",
			apierr.Message(res.Body))
		fedRequireNeverLoggedIn(t, tn, identityID)
	})

	t.Run("should refuse a request signed for a host that is not STS and issue no token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		akid := fixture.AWSAccessKeyID()
		identityID := fedNewIdentity(t, tn)
		fedAttachAws(t, tn, identityID, aws.AccountID(akid), "")

		// Action
		res := fedLoginAws(t, tn, identityID, fixture.SignedCallerIdentity(t, akid, "sts.attacker.test"))

		// Assert
		fedRequireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Signed STS request has an invalid host header", apierr.Message(res.Body))
		fedRequireNeverLoggedIn(t, tn, identityID)
	})

	t.Run("should answer 404 when the identity has no AWS auth", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		identityID := fedNewIdentity(t, tn)

		// Action
		res := fedLoginAws(t, tn, identityID, fixture.SignedCallerIdentity(t, fixture.AWSAccessKeyID(), "sts.amazonaws.com"))

		// Assert
		fedRequireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "AWS auth method not found for identity, did you configure AWS auth?", apierr.Message(res.Body))
		fedRequireNeverLoggedIn(t, tn, identityID)
	})
}

// fedOtherAccount is a 12-digit account that is not account.
func fedOtherAccount(account string) string {
	if account == "111111111111" {
		return "222222222222"
	}
	return "111111111111"
}

func fedAttachAws(t *testing.T, tn *harness.Tenant, identityID uuid.UUID, accounts, arns string) {
	t.Helper()
	body := api.AttachAwsAuthJSONRequestBody{}
	if accounts != "" {
		body.AllowedAccountIds = new(accounts)
	}
	if arns != "" {
		body.AllowedPrincipalArns = new(arns)
	}
	res, err := tn.Admin.API.AttachAwsAuthWithResponse(t.Context(), identityID.String(), body)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "attaching AWS auth returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
}

func fedLoginAws(t *testing.T, tn *harness.Tenant, identityID uuid.UUID, signed api.LoginWithAwsAuthJSONRequestBody) *api.LoginWithAwsAuthResponse {
	t.Helper()
	signed.IdentityId = identityID.String()
	res, err := tn.Anonymous(t).LoginWithAwsAuthWithResponse(t.Context(), signed)
	require.NoError(t, err)
	return res
}
