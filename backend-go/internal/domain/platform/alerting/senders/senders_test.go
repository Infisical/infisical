package senders

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/service"
	"github.com/infisical/api/internal/platform/slackwebhook"
)

type testMailer struct{ html string }

func (m *testMailer) SendAlertMail(_ context.Context, _ []string, _ string, html string) ([]string, error) {
	m.html = html
	return []string{"rejected@example.com"}, nil
}

func TestEmailUsesHTMLTemplateAndReportsRefusals(t *testing.T) {
	ctx := context.Background()
	mailer := &testMailer{}
	sender := emailSender{mailer: mailer}
	in := service.SendInput{Payload: service.Payload{Summary: "<message>"}}
	result, err := sender.Send(ctx, in)
	require.NoError(t, err)
	require.Equal(t, "No recipient for email channel", result.Error)
	in.Recipients = []service.Recipient{{Email: "rejected@example.com"}}
	result, err = sender.Send(ctx, in)
	require.NoError(t, err)
	require.True(t, result.Success)
	require.Equal(t, []string{"rejected@example.com"}, result.RejectedRecipients)
	require.Contains(t, mailer.html, "&lt;message&gt;")
}

func TestWebhookRejectsChangedDestinationAndBlockedIP(t *testing.T) {
	sender := New(Options{AllowHTTP: true})[models.ChannelWebhook]
	before := service.Config{"url": "https://example.com", "authType": "header", "authHeaderName": "X-API-Key", "authHeaderValue": "example-test-value"}
	after := service.Config{"url": "https://other.example", "authType": "header", "authHeaderName": "X-API-Key"}
	reuse := sender.(service.SecretReuseChecker)
	require.ErrorContains(t, reuse.AssertStoredSecretsReusable(after, before), "webhook URL changed")
	after["url"] = "https://example.com/"
	require.NoError(t, reuse.AssertStoredSecretsReusable(after, before))
	_, err := sender.Send(context.Background(), service.SendInput{Config: service.Config{"url": "http://127.0.0.1"}})
	require.EqualError(t, err, "Local IPs not allowed as URL")
}

func TestTargetSendersValidateConfig(t *testing.T) {
	senders := New(Options{})
	p := senders[models.ChannelPagerDuty]
	_, err := p.Parse(service.Config{"integrationKey": "invalid"})
	require.ErrorContains(t, err, "32-character hex string")
	i := senders[models.ChannelIncidentIO]
	_, err = i.Parse(service.Config{"url": "https://api.incident.io/v2/alert_events/http/sample?token=example"})
	require.ErrorContains(t, err, "Token field")
	c, err := i.Parse(service.Config{"url": "https://api.incident.io/v2/alert_events/http/sample", "token": " example "})
	require.NoError(t, err)
	require.Equal(t, "example", c["token"])
}

type missingChat struct{}

func (missingChat) PostSlack(context.Context, string, string, []string, slackwebhook.Payload) (bool, []SlackOutcome, error) {
	return true, nil, nil
}
func (missingChat) PostTeams(context.Context, string, string, string, []string, map[string]any) (service.SendResult, error) {
	return service.SendResult{}, errors.New("Teams unavailable")
}

func TestSlackAppReportsMissingIntegration(t *testing.T) {
	sender := slackApp{chat: missingChat{}}
	c := service.Config{"workflowIntegrationId": "1955fff4-bc46-42dd-bf1f-2ff44342e68d", "channels": []slackChannel{{ID: "C012345", Name: "alerts"}}}
	result, err := sender.Send(context.Background(), service.SendInput{Config: c})
	require.NoError(t, err)
	require.False(t, result.Success)
	require.Contains(t, result.Error, "no longer exists")
}
