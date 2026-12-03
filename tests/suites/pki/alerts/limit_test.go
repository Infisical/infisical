package alerts_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"sync"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/webhook"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

const (
	applicationExpiry     = "cert-manager.application.certificate.expiry"
	applicationRevocation = "cert-manager.application.certificate.revocation"
	maxApplicationAlerts  = 20
)

// createApplicationAlert sends a create for an alert on app as actor and returns the response,
// whatever its status.
func createApplicationAlert(t *testing.T, actor *harness.Principal, app pki.Application, eventType string, condition map[string]any, url string) *api.CreateAlertResponse {
	t.Helper()
	body := map[string]any{
		"name":         "alert-" + id.Short(),
		"resourceType": applicationResource,
		"resourceId":   app.ID.String(),
		"eventType":    eventType,
		"channels":     []map[string]any{fixture.WebhookChannel(url)},
	}
	if condition != nil {
		body["condition"] = condition
	}
	raw, err := json.Marshal(body)
	require.NoError(t, err)
	res, err := actor.API.CreateAlertWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(raw))
	require.NoError(t, err)
	return res
}

// applicationAlertCount lists app's alerts as actor and returns how many there are.
func applicationAlertCount(t *testing.T, actor *harness.Principal, app pki.Application) int {
	t.Helper()
	res, err := actor.API.ListAlertsWithResponse(t.Context(), &api.ListAlertsParams{ResourceType: applicationResource, ResourceId: &app.ID})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing alerts returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return len(res.JSON200.Alerts)
}

func expiryCondition(alertBefore string) map[string]any {
	return map[string]any{"alertBefore": alertBefore}
}

func TestApplicationAlert_Limit(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should accept several alerts of the same event on one application", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		app := pki.NewApplication(t, pki.CertManager(t, tn))
		sink := fixture.NewWebhookSink(t, tn, webhook.Service)

		// Action
		first := createApplicationAlert(t, tn.Admin, app, applicationExpiry, expiryCondition("30d"), sink.URL)
		second := createApplicationAlert(t, tn.Admin, app, applicationExpiry, expiryCondition("7d"), sink.URL)

		// Assert
		require.Equalf(t, http.StatusOK, first.StatusCode(), "creating the first alert answered: %s", apierr.Body(first.Body))
		require.Equalf(t, http.StatusOK, second.StatusCode(), "creating the second alert answered: %s", apierr.Body(second.Body))
		require.Equal(t, 2, applicationAlertCount(t, tn.Admin, app))
	})

	t.Run("should not go past the limit when creates arrive at once", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		app := pki.NewApplication(t, pki.CertManager(t, tn))
		sink := fixture.NewWebhookSink(t, tn, webhook.Service)

		// Action
		statuses := make([]int, maxApplicationAlerts+5)
		var wg sync.WaitGroup
		for i := range statuses {
			wg.Go(func() {
				statuses[i] = createApplicationAlert(t, tn.Admin, app, applicationExpiry, expiryCondition("30d"), sink.URL).StatusCode()
			})
		}
		wg.Wait()

		// Assert
		counts := map[int]int{}
		for _, status := range statuses {
			counts[status]++
		}
		require.Equal(t, map[int]int{http.StatusOK: maxApplicationAlerts, http.StatusBadRequest: 5}, counts)
		require.Equal(t, maxApplicationAlerts, applicationAlertCount(t, tn.Admin, app))
	})

	t.Run("should refuse an alert of another event once the application has the maximum", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		app := pki.NewApplication(t, pki.CertManager(t, tn))
		sink := fixture.NewWebhookSink(t, tn, webhook.Service)
		for range maxApplicationAlerts {
			res := createApplicationAlert(t, tn.Admin, app, applicationExpiry, expiryCondition("30d"), sink.URL)
			require.Equalf(t, http.StatusOK, res.StatusCode(), "creating an alert answered: %s", apierr.Body(res.Body))
		}

		// Action
		res := createApplicationAlert(t, tn.Admin, app, applicationRevocation, nil, sink.URL)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Regexp(t, `^'app-[^']+' can have at most 20 alerts\. Delete one before adding another\.$`, apierr.Message(res.Body))
		require.Equal(t, maxApplicationAlerts, applicationAlertCount(t, tn.Admin, app))
	})
}
