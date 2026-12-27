package gateway_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func awsLoginBody(idKey string, resourceID uuid.UUID) map[string]any {
	return map[string]any{
		"method":               "aws",
		idKey:                  resourceID.String(),
		"iamHttpRequestMethod": "POST",
		"iamRequestBody":       "e30=",
		"iamRequestHeaders":    "e30=",
	}
}

func TestGatewayLogin_Audit(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record a token login with the gateway as the actor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := newGateway(t, tn)

		// Action
		res := loginGateway(t, tn, enrollmentToken(t, tn, gw.ID))

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, []fixture.LoginAudit{{ActorType: "gateway", ActorID: gw.ID.String(), ResourceName: gw.Name, Method: "token", UserAgentType: "cli"}},
			fixture.LoginAudits(t, tn, "resource-auth-method-login", gw.ID, "gatewayId"))
	})

	t.Run("should record a refused login with the gateway as the actor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := newGateway(t, tn)
		before := getGateway(t, tn, gw.ID)

		// Action
		res, err := tn.Anonymous(t).LoginGatewayWithBodyWithResponse(t.Context(), "application/json",
			jsonBody(t, awsLoginBody("gatewayId", gw.ID)))
		require.NoError(t, err)

		// Assert
		requireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
		require.Equal(t,
			[]fixture.LoginAudit{{
				ActorType: "gateway", ActorID: gw.ID.String(), ResourceName: gw.Name, Method: "aws",
				ReasonCode: "method_mismatch", UserAgentType: "other",
			}},
			fixture.LoginAudits(t, tn, "resource-auth-method-login-failed", gw.ID, "gatewayId"))
		require.Equal(t, before, getGateway(t, tn, gw.ID))
	})
}

func TestRelayLogin_Audit(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record a token login with the relay as the actor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		relay := newRelay(t, tn)

		// Action
		res := loginRelay(t, tn, relayToken(t, tn, relay.ID))

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, []fixture.LoginAudit{{ActorType: "relay", ActorID: relay.ID.String(), ResourceName: relay.Name, Method: "token", UserAgentType: "cli"}},
			fixture.LoginAudits(t, tn, "resource-auth-method-login", relay.ID, "relayId"))
	})

	t.Run("should record a refused login with the relay as the actor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		relay := newRelay(t, tn)
		before := relayIDs(t, tn.Admin.API)

		// Action
		res, err := tn.Anonymous(t).LoginRelayWithBodyWithResponse(t.Context(), "application/json",
			jsonBody(t, awsLoginBody("relayId", relay.ID)))
		require.NoError(t, err)

		// Assert
		requireStatus(t, http.StatusUnauthorized, res.StatusCode(), res.Body)
		require.Equal(t,
			[]fixture.LoginAudit{{
				ActorType: "relay", ActorID: relay.ID.String(), ResourceName: relay.Name, Method: "aws",
				ReasonCode: "method_mismatch", UserAgentType: "other",
			}},
			fixture.LoginAudits(t, tn, "resource-auth-method-login-failed", relay.ID, "relayId"))
		require.Equal(t, before, relayIDs(t, tn.Admin.API))
	})
}
