package kmip_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/kms"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

type kmipServerView struct {
	ID         uuid.UUID
	CanRevoke  bool `json:"canRevoke"`
	AuthMethod struct {
		Method string
		Config map[string]any
	} `json:"authMethod"`
}

func getServer(t *testing.T, tn *harness.Tenant, serverID uuid.UUID) kmipServerView {
	t.Helper()
	res, err := tn.Admin.API.GetKmipServerWithResponse(t.Context(), serverID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return kms.Decode[kmipServerView](t, res.Body)
}

func awsAuthMethod(accountIDs, principalARNs string) map[string]any {
	return map[string]any{"method": "aws", "allowedAccountIds": accountIDs, "allowedPrincipalArns": principalARNs}
}

func createAwsServer(t *testing.T, tn *harness.Tenant, accountIDs, principalARNs string) kmipServer {
	t.Helper()
	res, err := tn.Admin.API.CreateKmipServerWithBodyWithResponse(t.Context(), "application/json", kms.JSON(t, map[string]any{
		"name": "s-" + id.Short(), "hostnamesOrIps": "kmip.example.com", "authMethod": awsAuthMethod(accountIDs, principalARNs),
	}))
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return kms.Decode[kmipServer](t, res.Body)
}

func loginServerAws(t *testing.T, tn *harness.Tenant, serverID uuid.UUID, accessKeyID string) *api.LoginKmipServerResponse {
	t.Helper()
	signed := fixture.SignedCallerIdentity(t, accessKeyID, "sts.amazonaws.com")
	res, err := tn.Anonymous(t).LoginKmipServerWithBodyWithResponse(t.Context(), "application/json", kms.JSON(t, map[string]any{
		"method":               "aws",
		"kmipServerId":         serverID,
		"iamHttpRequestMethod": signed.IamHttpRequestMethod,
		"iamRequestBody":       signed.IamRequestBody,
		"iamRequestHeaders":    signed.IamRequestHeaders,
	}))
	require.NoError(t, err)
	return res
}

func switchToAws(t *testing.T, tn *harness.Tenant, serverID uuid.UUID, accountIDs string) {
	t.Helper()
	res, err := tn.Admin.API.UpdateKmipServerWithBodyWithResponse(t.Context(), serverID, "application/json",
		kms.JSON(t, map[string]any{"authMethod": awsAuthMethod(accountIDs, "")}))
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
}

func accessTokenOf(t *testing.T, login *api.LoginKmipServerResponse) string {
	t.Helper()
	requireStatus(t, http.StatusOK, login.StatusCode(), login.Body)
	return kms.Decode[struct{ AccessToken string }](t, login.Body).AccessToken
}

func requireConnects(t *testing.T, tn *harness.Tenant, accessToken string) {
	t.Helper()
	res, err := tn.Client(t, accessToken).ConnectKmipServerWithResponse(t.Context())
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
}

func requireRevoked(t *testing.T, tn *harness.Tenant, accessToken string) {
	t.Helper()
	res, err := tn.Client(t, accessToken).ConnectKmipServerWithResponse(t.Context())
	require.NoError(t, err)
	requireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
	require.Equal(t, "KMIP server token has been revoked", apierr.Message(res.Body))
}

// requireTokenConnects requires a successful login whose access token the server can connect with.
func requireTokenConnects(t *testing.T, tn *harness.Tenant, server kmipServer, login *api.LoginKmipServerResponse) {
	t.Helper()
	accessToken := accessTokenOf(t, login)
	out := kms.Decode[struct {
		KmipServerID string `json:"kmipServerId"`
		TokenType    string
	}](t, login.Body)
	require.Equal(t, []string{server.ID.String(), "Bearer"}, []string{out.KmipServerID, out.TokenType})
	requireConnects(t, tn, accessToken)
}

func TestKmipServerLogin(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should issue a token that connects when the AWS account is allowed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		akid := fixture.AWSAccessKeyID()
		server := createAwsServer(t, tn, aws.AccountID(akid), "")

		// Action
		res := loginServerAws(t, tn, server.ID, akid)

		// Assert
		requireTokenConnects(t, tn, server, res)
	})

	t.Run("should issue a token that connects when the principal ARN matches an allowed pattern", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		akid := fixture.AWSAccessKeyID()
		server := createAwsServer(t, tn, "", "arn:aws:iam::"+aws.AccountID(akid)+":user/*")

		// Action
		res := loginServerAws(t, tn, server.ID, akid)

		// Assert
		requireTokenConnects(t, tn, server, res)
	})

	t.Run("should refuse AWS login and issue no token when the account is not allowed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		server := createAwsServer(t, tn, aws.AccountID(fixture.AWSAccessKeyID()), "")
		before := getServer(t, tn, server.ID)

		// Action
		res := loginServerAws(t, tn, server.ID, fixture.AWSAccessKeyID())

		// Assert
		requireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
		require.Equal(t, "Access denied: AWS account ID not allowed.", apierr.Message(res.Body))
		require.NotContains(t, string(res.Body), "accessToken")
		require.False(t, before.CanRevoke)
		require.Equal(t, before, getServer(t, tn, server.ID))
	})

	t.Run("should refuse AWS login and issue no token when the principal ARN is not allowed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		akid := fixture.AWSAccessKeyID()
		account := aws.AccountID(akid)
		server := createAwsServer(t, tn, account, "arn:aws:iam::"+account+":role/*")
		before := getServer(t, tn, server.ID)

		// Action
		res := loginServerAws(t, tn, server.ID, akid)

		// Assert
		requireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
		require.Equal(t, "Access denied: AWS principal ARN not allowed. [principal-arn=arn:aws:iam::"+account+":user/infisical]",
			apierr.Message(res.Body))
		require.NotContains(t, string(res.Body), "accessToken")
		require.Equal(t, before, getServer(t, tn, server.ID))
	})

	t.Run("should refuse AWS login when the server uses token auth", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		server := createServer(t, tn, "kmip.example.com")
		token := mintEnrollmentToken(t, tn, server.ID)
		before := getServer(t, tn, server.ID)

		// Action
		res := loginServerAws(t, tn, server.ID, fixture.AWSAccessKeyID())

		// Assert
		requireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
		require.Equal(t, "KMIP server is not configured for AWS authentication", apierr.Message(res.Body))
		require.Equal(t, before, getServer(t, tn, server.ID))
		enrolled, _ := loginServer(t, tn, token)
		requireStatus(t, http.StatusOK, enrolled.StatusCode(), enrolled.Body)
	})

	t.Run("should refuse token enrollment and accept AWS login when a server is switched from token to AWS auth", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		server := createServer(t, tn, "kmip.example.com")
		pending := mintEnrollmentToken(t, tn, server.ID)
		akid := fixture.AWSAccessKeyID()
		switchToAws(t, tn, server.ID, aws.AccountID(akid))
		before := getServer(t, tn, server.ID)

		// Action
		enrolled, _ := loginServer(t, tn, pending)
		minted, err := tn.Admin.API.GenerateKmipServerEnrollmentTokenWithResponse(t.Context(), server.ID)
		require.NoError(t, err)

		// Assert
		require.Equal(t, "aws", before.AuthMethod.Method)
		requireStatus(t, http.StatusBadRequest, enrolled.StatusCode(), enrolled.Body)
		require.Equal(t, "Invalid enrollment token", apierr.Message(enrolled.Body))
		requireStatus(t, http.StatusBadRequest, minted.StatusCode(), minted.Body)
		require.Equal(t, "KMIP server is not configured for token authentication (current method: aws)", apierr.Message(minted.Body))
		require.Equal(t, before, getServer(t, tn, server.ID))
		requireTokenConnects(t, tn, server, loginServerAws(t, tn, server.ID, akid))
	})

	t.Run("should keep a running server's access token working when its auth method is switched", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		server := enrollServer(t, tn)

		// Action
		switchToAws(t, tn, server.ID, aws.AccountID(fixture.AWSAccessKeyID()))

		// Assert
		requireConnects(t, tn, server.token)
	})

	t.Run("should reject the previous access token when the server logs in again with an enrollment token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		server := enrollServer(t, tn)

		// Action
		res, current := loginServer(t, tn, mintEnrollmentToken(t, tn, server.ID))
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)

		// Assert
		requireRevoked(t, tn, server.token)
		requireConnects(t, tn, current)
	})

	t.Run("should reject the previous access token when the server logs in again with AWS", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		akid := fixture.AWSAccessKeyID()
		server := createAwsServer(t, tn, aws.AccountID(akid), "")
		previous := accessTokenOf(t, loginServerAws(t, tn, server.ID, akid))
		requireConnects(t, tn, previous)

		// Action
		current := accessTokenOf(t, loginServerAws(t, tn, server.ID, akid))

		// Assert
		requireRevoked(t, tn, previous)
		requireConnects(t, tn, current)
	})
}

func TestKmipServerLogin_Audit(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record a token login with the KMIP server as the actor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		server := createServer(t, tn, "kmip.example.com")

		// Action
		res, _ := loginServer(t, tn, mintEnrollmentToken(t, tn, server.ID))

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, []fixture.LoginAudit{{ActorType: "kmipServer", ActorID: server.ID.String(), ResourceName: server.Name, Method: "token", UserAgentType: "cli"}},
			fixture.LoginAudits(t, tn, "resource-auth-method-login", server.ID, "kmipServerId"))
	})

	t.Run("should record an AWS login with the KMIP server as the actor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		akid := fixture.AWSAccessKeyID()
		server := createAwsServer(t, tn, aws.AccountID(akid), "")

		// Action
		res := loginServerAws(t, tn, server.ID, akid)

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, []fixture.LoginAudit{{ActorType: "kmipServer", ActorID: server.ID.String(), ResourceName: server.Name, Method: "aws", UserAgentType: "other"}},
			fixture.LoginAudits(t, tn, "resource-auth-method-login", server.ID, "kmipServerId"))
	})

	t.Run("should record a refused login with the KMIP server as the actor when the method does not match", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		server := createServer(t, tn, "kmip.example.com")
		before := getServer(t, tn, server.ID)

		// Action
		res := loginServerAws(t, tn, server.ID, fixture.AWSAccessKeyID())

		// Assert
		requireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
		require.Equal(t,
			[]fixture.LoginAudit{{
				ActorType: "kmipServer", ActorID: server.ID.String(), ResourceName: server.Name, Method: "aws",
				ReasonCode: "method_mismatch", UserAgentType: "other",
			}},
			fixture.LoginAudits(t, tn, "resource-auth-method-login-failed", server.ID, "kmipServerId"))
		require.Equal(t, before, getServer(t, tn, server.ID))
	})

	t.Run("should record a refused login with the KMIP server as the actor when the account is not allowed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		server := createAwsServer(t, tn, aws.AccountID(fixture.AWSAccessKeyID()), "")
		before := getServer(t, tn, server.ID)

		// Action
		res := loginServerAws(t, tn, server.ID, fixture.AWSAccessKeyID())

		// Assert
		requireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
		require.Equal(t,
			[]fixture.LoginAudit{{
				ActorType: "kmipServer", ActorID: server.ID.String(), ResourceName: server.Name, Method: "aws",
				ReasonCode: "account_id_not_allowed", UserAgentType: "other",
			}},
			fixture.LoginAudits(t, tn, "resource-auth-method-login-failed", server.ID, "kmipServerId"))
		require.Equal(t, before, getServer(t, tn, server.ID))
	})
}
