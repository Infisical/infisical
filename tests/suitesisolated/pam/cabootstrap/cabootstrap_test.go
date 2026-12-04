package cabootstrap_test

import (
	"context"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// concurrentConnects is three times the pool, so every connection is held while the CA is first created.
const concurrentConnects = 12

func TestGatewayCABootstrap_ConcurrentFirstConnects(t *testing.T) {
	h := harness.From(t)

	t.Run("should connect every gateway of a new organization when more connect at once than the database pool holds", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		relayName := "rl-" + id.Short()
		relay, err := tn.Admin.API.CreateRelayWithBodyWithResponse(t.Context(), "application/json", pam.JSONBody(t, map[string]any{
			"name": relayName, "host": relayName + ".relay.test", "authMethod": map[string]any{"method": "token"},
		}))
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, relay)
		gatewayIDs := make([]uuid.UUID, concurrentConnects)
		agents := make([]*api.ClientWithResponses, concurrentConnects)
		for i := range concurrentConnects {
			gw := pam.NewOfflineGateway(t, tn)
			gatewayIDs[i], agents[i] = gw.ID, pam.EnrollGateway(t, tn, gw.ID)
		}

		// Action
		ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
		defer cancel()
		results := make([]string, concurrentConnects)
		var wg sync.WaitGroup
		for i, agent := range agents {
			wg.Go(func() {
				res, err := agent.ConnectGatewayWithResponse(ctx, api.ConnectGatewayJSONRequestBody{RelayName: &relayName})
				switch {
				case err != nil:
					results[i] = err.Error()
				case res.StatusCode() != http.StatusOK:
					results[i] = apierr.Body(res.Body)
				}
			})
		}
		wg.Wait()

		// Assert
		for i, failure := range results {
			require.Emptyf(t, failure, "gateway %d of %d failed to connect", i+1, concurrentConnects)
		}
		for _, gatewayID := range gatewayIDs {
			res, err := tn.Admin.API.GetGatewayWithResponse(t.Context(), gatewayID)
			require.NoError(t, err)
			pam.RequireStatus(t, http.StatusOK, res)
			require.NotNil(t, res.JSON200.RelayId)
		}
	})
}
