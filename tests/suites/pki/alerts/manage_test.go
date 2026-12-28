package alerts_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/webhook"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// certManagerAlerts lists the alerts covering the whole of Certificate Manager.
func certManagerAlerts(t *testing.T, tn *harness.Tenant) []uuid.UUID {
	t.Helper()
	res, err := tn.Admin.API.ListAlertsWithResponse(t.Context(), &api.ListAlertsParams{ResourceType: certManagerResource})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing alerts returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	out := []uuid.UUID{}
	for _, a := range res.JSON200.Alerts {
		out = append(out, a.Id)
	}
	return out
}

func TestCertificateAlert_Manage(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should read back every edited field", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		first, second := pki.NewApplication(t, proj), pki.NewApplication(t, proj)
		before := fixture.NewWebhookSink(t, tn, webhook.Service)
		after := fixture.NewWebhookSink(t, tn, webhook.Service)
		alertID := fixture.NewCertificateExpiryAlert(t, tn.Admin, first.ID, "14d", before.URL)
		channelID := requireAlert(t, tn.Admin, alertID).JSON200.Alert.Channels[0].Id
		raw, err := json.Marshal(map[string]any{
			"name":        "renamed",
			"description": "edited",
			"enabled":     false,
			"condition":   map[string]any{"alertBefore": "30d", "applicationIds": []string{second.ID.String()}},
			"channels": []map[string]any{{
				"id": channelID, "name": "renamed-hook", "channelType": "webhook", "config": map[string]any{"url": after.URL},
			}},
		})
		require.NoError(t, err)

		// Action
		res, err := tn.Admin.API.UpdateAlertWithBodyWithResponse(t.Context(), alertID, "application/json", bytes.NewReader(raw))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "updating the alert: %s", apierr.Body(res.Body))
		got := requireAlert(t, tn.Admin, alertID).JSON200.Alert
		require.Equal(t, "renamed", got.Name)
		require.Equal(t, new("edited"), got.Description)
		require.False(t, got.Enabled)
		require.Equal(t, map[string]any{"alertBefore": "30d", "applicationIds": []any{second.ID.String()}}, got.Condition)
		require.Len(t, got.Channels, 1)
		require.Equal(t, "renamed-hook", got.Channels[0].Name)
		require.Equal(t, after.URL, got.Channels[0].Config["url"])
	})

	t.Run("should read back a Slack channel without its webhook URL", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		app := pki.NewApplication(t, pki.CertManager(t, tn))
		slack := fixture.NewWebhookSink(t, tn, webhook.Slack)
		alertID := fixture.NewAlert(t, tn.Admin, map[string]any{
			"name": "issued", "resourceType": certManagerResource, "eventType": certManagerIssuance,
			"condition": map[string]any{"applicationIds": []string{app.ID.String()}},
			"channels":  []map[string]any{{"name": "slack", "channelType": "slack", "config": map[string]any{"webhookUrl": slack.URL}}},
		})

		// Action
		res := requireAlert(t, tn.Admin, alertID)

		// Assert
		require.NotContains(t, string(res.Body), slack.URL)
		require.Len(t, res.JSON200.Alert.Channels, 1)
		config := res.JSON200.Alert.Channels[0].Config
		require.NotContains(t, config, "webhookUrl")
		require.Equal(t, true, config["hasWebhookUrl"])
	})

	t.Run("should read back a Microsoft Teams channel without its webhook URL", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		app := pki.NewApplication(t, pki.CertManager(t, tn))
		teams := fixture.NewWebhookSink(t, tn, webhook.Service)
		alertID := fixture.NewAlert(t, tn.Admin, map[string]any{
			"name": "issued", "resourceType": certManagerResource, "eventType": certManagerIssuance,
			"condition": map[string]any{"applicationIds": []string{app.ID.String()}},
			"channels":  []map[string]any{{"name": "teams", "channelType": "microsoft-teams", "config": map[string]any{"webhookUrl": teams.URL}}},
		})

		// Action
		res := requireAlert(t, tn.Admin, alertID)

		// Assert
		require.NotContains(t, string(res.Body), teams.URL)
		require.Len(t, res.JSON200.Alert.Channels, 1)
		config := res.JSON200.Alert.Channels[0].Config
		require.NotContains(t, config, "webhookUrl")
		require.Equal(t, true, config["hasWebhookUrl"])
	})

	t.Run("should remove a deleted alert from reads and lists", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		app := pki.NewApplication(t, pki.CertManager(t, tn))
		sink := fixture.NewWebhookSink(t, tn, webhook.Service)
		deleted := fixture.NewCertificateExpiryAlert(t, tn.Admin, app.ID, "14d", sink.URL)
		kept := fixture.NewAlert(t, tn.Admin, map[string]any{
			"name": "issued", "resourceType": certManagerResource, "eventType": certManagerIssuance,
			"channels": []map[string]any{fixture.WebhookChannel(sink.URL)},
		})

		// Action
		res, err := tn.Admin.API.DeleteAlertWithResponse(t.Context(), deleted)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting the alert: %s", apierr.Body(res.Body))
		requireNoAlert(t, tn.Admin, deleted)
		require.Equal(t, []uuid.UUID{kept}, certManagerAlerts(t, tn))
	})

	t.Run("should refuse an application auditor's update and keep the alert's name", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		app := pki.NewApplication(t, pki.CertManager(t, tn))
		sink := fixture.NewWebhookSink(t, tn, webhook.Service)
		alertID := applicationIssuanceAlert(t, tn.Admin, app, sink.URL)
		auditor := pki.NewMember(t, app, "auditor", "auditor")
		name := requireAlert(t, auditor, alertID).JSON200.Alert.Name

		// Action
		res, err := auditor.API.UpdateAlertWithBodyWithResponse(t.Context(), alertID, "application/json", strings.NewReader(`{"name": "renamed"}`))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, name, requireAlert(t, tn.Admin, alertID).JSON200.Alert.Name)
	})

	t.Run("should refuse an application auditor's delete and keep the alert", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		app := pki.NewApplication(t, pki.CertManager(t, tn))
		sink := fixture.NewWebhookSink(t, tn, webhook.Service)
		alertID := applicationIssuanceAlert(t, tn.Admin, app, sink.URL)
		auditor := pki.NewMember(t, app, "auditor", "auditor")
		requireAlert(t, auditor, alertID)

		// Action
		res, err := auditor.API.DeleteAlertWithResponse(t.Context(), alertID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		requireAlert(t, tn.Admin, alertID)
	})

	t.Run("should answer another organization's alert id with the same 404 as an unknown id", func(t *testing.T) {
		t.Parallel()

		operations := []struct {
			name string
			call func(t *testing.T, caller *harness.Principal, id uuid.UUID) (int, []byte)
		}{
			{"read", func(t *testing.T, caller *harness.Principal, id uuid.UUID) (int, []byte) {
				res := readAlert(t, caller, id)
				return res.StatusCode(), res.Body
			}},
			{"update", func(t *testing.T, caller *harness.Principal, id uuid.UUID) (int, []byte) {
				res, err := caller.API.UpdateAlertWithBodyWithResponse(t.Context(), id, "application/json", strings.NewReader(`{"name": "renamed"}`))
				require.NoError(t, err)
				return res.StatusCode(), res.Body
			}},
			{"delete", func(t *testing.T, caller *harness.Principal, id uuid.UUID) (int, []byte) {
				res, err := caller.API.DeleteAlertWithResponse(t.Context(), id)
				require.NoError(t, err)
				return res.StatusCode(), res.Body
			}},
		}

		for _, op := range operations {
			t.Run(op.name, func(t *testing.T) {
				t.Parallel()

				// Setup
				owner, other := h.NewTenant(t), h.NewTenant(t)
				app := pki.NewApplication(t, pki.CertManager(t, owner))
				sink := fixture.NewWebhookSink(t, owner, webhook.Service)
				alertID := fixture.NewCertificateExpiryAlert(t, owner.Admin, app.ID, "14d", sink.URL)
				name := requireAlert(t, owner.Admin, alertID).JSON200.Alert.Name
				unknownID := uuid.New()

				// Action
				crossStatus, crossBody := op.call(t, other.Admin, alertID)
				unknownStatus, unknownBody := op.call(t, other.Admin, unknownID)

				// Assert
				require.Equalf(t, http.StatusNotFound, crossStatus, "answered: %s", apierr.Body(crossBody))
				require.Equalf(t, http.StatusNotFound, unknownStatus, "answered: %s", apierr.Body(unknownBody))
				require.Equal(t, apierr.Public(t, bytes.ReplaceAll(unknownBody, []byte(unknownID.String()), []byte(alertID.String()))),
					apierr.Public(t, crossBody))
				require.Equal(t, name, requireAlert(t, owner.Admin, alertID).JSON200.Alert.Name)
			})
		}
	})
}

const (
	incidentIoSourceURL = "https://api.incident.io/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66"
	incidentIoOtherURL  = "https://api.incident.io/v2/alert_events/http/01HZXK4N8Q2M7V6C5B4A3D2E1F"
	incidentIoToken     = "incident-source-token-9f3c1a"
)

func incidentIoAlertBody(url, token string) map[string]any {
	config := map[string]any{"url": url}
	if token != "" {
		config["token"] = token
	}
	return map[string]any{
		"name":         "on-call",
		"resourceType": certManagerResource,
		"eventType":    certManagerIssuance,
		"channels": []map[string]any{{
			"name": "incident-io", "channelType": "incident-io", "config": config,
		}},
	}
}

func TestCertificateAlert_IncidentIo(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should read back the source URL and hide the token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		alertID := fixture.NewAlert(t, tn.Admin, incidentIoAlertBody(incidentIoSourceURL, incidentIoToken))
		res := requireAlert(t, tn.Admin, alertID)

		// Assert
		require.NotContains(t, string(res.Body), incidentIoToken)
		require.Len(t, res.JSON200.Alert.Channels, 1)
		config := res.JSON200.Alert.Channels[0].Config
		require.Equal(t, incidentIoSourceURL, config["url"])
		require.Equal(t, true, config["hasToken"])
		require.NotContains(t, config, "token")
	})

	t.Run("should keep the saved token when an update leaves it out", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		alertID := fixture.NewAlert(t, tn.Admin, incidentIoAlertBody(incidentIoSourceURL, incidentIoToken))
		channelID := requireAlert(t, tn.Admin, alertID).JSON200.Alert.Channels[0].Id
		raw, err := json.Marshal(map[string]any{
			"channels": []map[string]any{{
				"id": channelID, "name": "incident-io", "channelType": "incident-io",
				"config": map[string]any{"url": incidentIoSourceURL},
			}},
		})
		require.NoError(t, err)

		// Action
		res, err := tn.Admin.API.UpdateAlertWithBodyWithResponse(t.Context(), alertID, "application/json", bytes.NewReader(raw))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "updating the alert: %s", apierr.Body(res.Body))
		got := requireAlert(t, tn.Admin, alertID)
		require.NotContains(t, string(got.Body), incidentIoToken)
		config := got.JSON200.Alert.Channels[0].Config
		require.Equal(t, incidentIoSourceURL, config["url"])
		require.Equal(t, true, config["hasToken"])
	})

	t.Run("should refuse a URL change that does not include the token again, and keep the saved channel", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		alertID := fixture.NewAlert(t, tn.Admin, incidentIoAlertBody(incidentIoSourceURL, incidentIoToken))
		channelID := requireAlert(t, tn.Admin, alertID).JSON200.Alert.Channels[0].Id
		raw, err := json.Marshal(map[string]any{
			"channels": []map[string]any{{
				"id": channelID, "name": "incident-io", "channelType": "incident-io",
				"config": map[string]any{"url": incidentIoOtherURL},
			}},
		})
		require.NoError(t, err)

		// Action
		res, err := tn.Admin.API.UpdateAlertWithBodyWithResponse(t.Context(), alertID, "application/json", bytes.NewReader(raw))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "updating the alert: %s", apierr.Body(res.Body))
		require.Contains(t, apierr.Message(res.Body), "Enter the alert source token again")
		got := requireAlert(t, tn.Admin, alertID)
		config := got.JSON200.Alert.Channels[0].Config
		require.Equal(t, incidentIoSourceURL, config["url"])
		require.Equal(t, true, config["hasToken"])
		require.NotContains(t, string(got.Body), incidentIoToken)
	})

	t.Run("should refuse a source URL or token the channel cannot send, and create nothing", func(t *testing.T) {
		t.Parallel()

		cases := []struct {
			name    string
			url     string
			token   string
			message string
		}{
			{
				name:    "http",
				url:     "http://api.incident.io/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66",
				token:   incidentIoToken,
				message: "HTTPS URL of an incident.io HTTP alert source",
			},
			{
				name:    "other host",
				url:     "https://example.com/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66",
				token:   incidentIoToken,
				message: "HTTPS URL of an incident.io HTTP alert source",
			},
			{
				name:    "missing token",
				url:     incidentIoSourceURL,
				token:   "",
				message: "Enter the alert source token",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()

				// Setup
				tn := h.NewTenant(t)
				before := certManagerAlerts(t, tn)
				raw, err := json.Marshal(incidentIoAlertBody(tc.url, tc.token))
				require.NoError(t, err)

				// Action
				res, err := tn.Admin.API.CreateAlertWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(raw))

				// Assert
				require.NoError(t, err)
				require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "creating the alert: %s", apierr.Body(res.Body))
				require.Contains(t, apierr.Message(res.Body), tc.message)
				require.Equal(t, before, certManagerAlerts(t, tn))
			})
		}
	})
}
