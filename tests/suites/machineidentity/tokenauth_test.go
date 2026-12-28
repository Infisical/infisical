package machineidentity_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestTokenAuth_Tokens(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should authenticate with a created token and stop on revoke", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		identityID := tokenAuthIdentity(t, tn)
		created := newTokenAuthToken(t, tn.Admin.API, identityID)
		c := tn.Client(t, created.JSON200.AccessToken)
		requireWorks(t, c)

		// Action
		res, err := tn.Admin.API.RevokeTokenAuthTokenWithResponse(t.Context(), created.JSON200.TokenData.Id)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		waitForStatus(t, http.StatusUnauthorized, func() (int, []byte) { return whoami(t, c) })
	})

	t.Run("should answer 404 when a token is revoked twice", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		created := newTokenAuthToken(t, tn.Admin.API, tokenAuthIdentity(t, tn))
		tokenID := created.JSON200.TokenData.Id
		first, err := tn.Admin.API.RevokeTokenAuthTokenWithResponse(t.Context(), tokenID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, first.StatusCode(), first.Body)

		// Action
		res, err := tn.Admin.API.RevokeTokenAuthTokenWithResponse(t.Context(), tokenID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "not found or already revoked")
	})

	t.Run("should list tokens by name and never their values", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		identityID := tokenAuthIdentity(t, tn)
		ci := createTokenAuthToken(t, tn.Admin.API, identityID, "ci")
		deploy := createTokenAuthToken(t, tn.Admin.API, identityID, "deploy")

		// Action
		res, err := tn.Admin.API.GetTokenAuthTokensWithResponse(t.Context(), identityID.String(), nil)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		names := []string{}
		for _, tok := range res.JSON200.Tokens {
			if tok.Name != nil {
				names = append(names, *tok.Name)
			}
		}
		require.ElementsMatch(t, []string{"ci", "deploy"}, names)
		require.NotContains(t, string(res.Body), ci.JSON200.AccessToken)
		require.NotContains(t, string(res.Body), deploy.JSON200.AccessToken)
	})

	t.Run("should return every token exactly once and the total when two pages are read by offset", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		identityID := tokenAuthIdentity(t, tn)
		names := newTokenAuthTokens(t, tn.Admin.API, identityID, 5)
		first := listTokenAuthTokens(t, tn.Admin.API, identityID, tokenPage(0, 3))

		// Action
		second := listTokenAuthTokens(t, tn.Admin.API, identityID, tokenPage(3, 3))

		// Assert
		require.ElementsMatch(t, names, append(tokenNames(first), tokenNames(second)...))
		require.EqualValues(t, 5, second.JSON200.TotalCount)
	})

	t.Run("should return the tokens past the hundredth when the offset is above 100", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		identityID := tokenAuthIdentity(t, tn)
		newTokenAuthTokens(t, tn.Admin.API, identityID, 103)

		// Action
		res := listTokenAuthTokens(t, tn.Admin.API, identityID, tokenPage(101, 100))

		// Assert
		require.Len(t, res.JSON200.Tokens, 2)
	})

	t.Run("should refuse creating a token without create-token permission", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		identityID := tokenAuthIdentity(t, tn)
		member := tn.NewMachineIdentity(t, harness.OrgRole("member"))

		// Action
		res := createTokenAuthToken(t, member.API, identityID, "sneaky")

		// Assert
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		listed, err := tn.Admin.API.GetTokenAuthTokensWithResponse(t.Context(), identityID.String(), nil)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, listed.StatusCode(), listed.Body)
		require.Empty(t, listed.JSON200.Tokens)
	})
}

// authEditor holds every action that lets an actor log in as another identity, and nothing
// else.
var authEditor = fixture.Permission{
	Subject: "identity",
	Action:  []string{"read", "create", "edit", "edit-auth", "revoke-auth", "create-token"},
}

func TestTokenAuth_AuthActionsOnly(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	for _, role := range []string{"member", "admin"} {
		t.Run("should let an identity holding only the auth actions attach, update, mint and revoke token auth on a "+role+" identity", func(t *testing.T) {
			t.Parallel()
			spec.Why(t, "on the new privilege system holding the action is the authorization, whatever the target's role")

			// Setup
			tn := h.NewTenant(t)
			fixture.NewOrgRole(t, tn, "auth-editor", authEditor)
			actor := tn.NewMachineIdentity(t, harness.OrgRole("auth-editor"))
			targetID := createIdentity(t, tn, api.CreateMachineIdentityJSONRequestBody{Role: new(role)})
			ctx, target := t.Context(), targetID.String()

			// Action
			attached, err := actor.API.AttachTokenAuthWithResponse(ctx, target, api.AttachTokenAuthJSONRequestBody{})
			require.NoError(t, err)
			updated, err := actor.API.UpdateTokenAuthWithResponse(ctx, target, api.UpdateTokenAuthJSONRequestBody{AccessTokenTTL: new(1800)})
			require.NoError(t, err)
			minted := createTokenAuthToken(t, actor.API, targetID, "delegated")
			revoked, err := actor.API.DeleteTokenAuthWithResponse(ctx, target)
			require.NoError(t, err)

			// Assert
			requireStatus(t, http.StatusOK, attached.StatusCode(), attached.Body)
			requireStatus(t, http.StatusOK, updated.StatusCode(), updated.Body)
			requireStatus(t, http.StatusOK, minted.StatusCode(), minted.Body)
			requireStatus(t, http.StatusOK, revoked.StatusCode(), revoked.Body)
			waitForStatus(t, http.StatusUnauthorized, func() (int, []byte) { return whoami(t, tn.Client(t, minted.JSON200.AccessToken)) })
		})
	}
}

// tokenAuthIdentity creates a member identity with only token auth attached.
func tokenAuthIdentity(t *testing.T, tn *harness.Tenant) uuid.UUID {
	t.Helper()
	identityID := createIdentity(t, tn, api.CreateMachineIdentityJSONRequestBody{})
	attachTokenAuth(t, tn, identityID, api.AttachTokenAuthJSONRequestBody{})
	return identityID
}

func attachTokenAuth(t *testing.T, tn *harness.Tenant, identityID uuid.UUID, body api.AttachTokenAuthJSONRequestBody) {
	t.Helper()
	res, err := tn.Admin.API.AttachTokenAuthWithResponse(t.Context(), identityID.String(), body)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
}

func createTokenAuthToken(t *testing.T, c *api.ClientWithResponses, identityID uuid.UUID, name string) *api.CreateTokenAuthTokenResponse {
	t.Helper()
	res, err := c.CreateTokenAuthTokenWithResponse(t.Context(), identityID.String(), api.CreateTokenAuthTokenJSONRequestBody{Name: &name})
	require.NoError(t, err)
	return res
}

// newTokenAuthTokens creates count named tokens and returns their names.
func newTokenAuthTokens(t *testing.T, c *api.ClientWithResponses, identityID uuid.UUID, count int) []string {
	t.Helper()
	names := make([]string, count)
	for i := range count {
		names[i] = fmt.Sprintf("token-%03d", i+1)
		res := createTokenAuthToken(t, c, identityID, names[i])
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	}
	return names
}

func listTokenAuthTokens(t *testing.T, c *api.ClientWithResponses, identityID uuid.UUID, params *api.GetTokenAuthTokensParams) *api.GetTokenAuthTokensResponse {
	t.Helper()
	res, err := c.GetTokenAuthTokensWithResponse(t.Context(), identityID.String(), params)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return res
}

func tokenPage(offset, limit float32) *api.GetTokenAuthTokensParams {
	return &api.GetTokenAuthTokensParams{Offset: &offset, Limit: &limit}
}

func tokenNames(res *api.GetTokenAuthTokensResponse) []string {
	names := []string{}
	for _, tok := range res.JSON200.Tokens {
		if tok.Name != nil {
			names = append(names, *tok.Name)
		}
	}
	return names
}

func newTokenAuthToken(t *testing.T, c *api.ClientWithResponses, identityID uuid.UUID) *api.CreateTokenAuthTokenResponse {
	t.Helper()
	res := createTokenAuthToken(t, c, identityID, "token")
	require.NotNilf(t, res.JSON200, "creating a token returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}
