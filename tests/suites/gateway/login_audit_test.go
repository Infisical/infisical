package gateway_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// loginAudit is the part of a login audit row these tests assert on.
type loginAudit struct {
	ActorType    string
	ActorID      any
	ResourceName any
	Method       any
	ReasonCode   any
}

// loginAudits waits until the org has an audit row of eventType about resourceID, and
// returns every such row.
func loginAudits(t *testing.T, tn *harness.Tenant, eventType string, resourceID uuid.UUID, actorKey string) []loginAudit {
	t.Helper()
	got, err := wait.For(t.Context(), func(ctx context.Context) ([]loginAudit, bool, error) {
		res, err := tn.Admin.API.ListOrganizationAuditLogsWithResponse(ctx, &api.ListOrganizationAuditLogsParams{
			EventType: new(eventType),
			StartDate: new(time.Now().UTC().Add(-time.Hour).Truncate(time.Second)),
			Limit:     new(float32(100)),
		})
		if err != nil || res.JSON200 == nil {
			return nil, false, err
		}
		var rows []loginAudit
		for _, l := range res.JSON200.AuditLogs {
			metadata, _ := l.Event.Metadata.(map[string]any)
			if metadata["resourceId"] != resourceID.String() {
				continue
			}
			actor, _ := l.Actor.Metadata.(map[string]any)
			rows = append(rows, loginAudit{
				ActorType:    l.Actor.Type,
				ActorID:      actor[actorKey],
				ResourceName: metadata["resourceName"],
				Method:       metadata["method"],
				ReasonCode:   metadata["reasonCode"],
			})
		}
		return rows, len(rows) > 0, nil
	})
	require.NoError(t, err)
	return got
}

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
		require.Equal(t, []loginAudit{{ActorType: "gateway", ActorID: gw.ID.String(), ResourceName: gw.Name, Method: "token"}},
			loginAudits(t, tn, "resource-auth-method-login", gw.ID, "gatewayId"))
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
			[]loginAudit{{
				ActorType: "gateway", ActorID: gw.ID.String(), ResourceName: gw.Name, Method: "aws",
				ReasonCode: "method_mismatch",
			}},
			loginAudits(t, tn, "resource-auth-method-login-failed", gw.ID, "gatewayId"))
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
		require.Equal(t, []loginAudit{{ActorType: "relay", ActorID: relay.ID.String(), ResourceName: relay.Name, Method: "token"}},
			loginAudits(t, tn, "resource-auth-method-login", relay.ID, "relayId"))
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
			[]loginAudit{{
				ActorType: "relay", ActorID: relay.ID.String(), ResourceName: relay.Name, Method: "aws",
				ReasonCode: "method_mismatch",
			}},
			loginAudits(t, tn, "resource-auth-method-login-failed", relay.ID, "relayId"))
		require.Equal(t, before, relayIDs(t, tn.Admin.API))
	})
}
