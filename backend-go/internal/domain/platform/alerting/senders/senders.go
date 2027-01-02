package senders

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/service"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

type Options struct {
	Logger           *slog.Logger
	Policy           egress.Policy
	Mailer           Mailer
	Notifications    NotificationMailer
	Chat             ChatDelivery
	Slack            SlackIntegration
	Messages         MessageRecorder
	AllowHTTP, Cloud bool
	Now              func() time.Time
}

func New(in Options) map[models.ChannelType]service.Sender {
	if in.Now == nil {
		in.Now = time.Now
	}
	if in.Logger == nil {
		in.Logger = slog.Default()
	}
	httpClient := in.Policy.HTTPClient(models.ChannelHTTPTimeout)
	httpClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return map[models.ChannelType]service.Sender{
		models.ChannelEmail:          emailSender{mailer: in.Mailer, notifications: in.Notifications},
		models.ChannelSlack:          incomingSender{client: httpClient, label: "Slack", host: "hooks.slack.com", payload: func(p service.Payload) any { return SlackPayload(p) }},
		models.ChannelSlackApp:       slackApp{logger: in.Logger, chat: in.Chat, access: in.Slack, messages: in.Messages},
		models.ChannelMicrosoftTeams: teamsSender{client: httpClient, chat: in.Chat},
		models.ChannelPagerDuty:      targetSender{client: httpClient, now: in.Now},
		models.ChannelIncidentIO:     targetSender{client: httpClient, incident: true, now: in.Now},
		models.ChannelWebhook:        webhookSender{client: httpClient, allowHTTP: in.AllowHTTP, cloud: in.Cloud, now: in.Now},
	}
}

func text(c service.Config, k string) string { s, _ := c[k].(string); return s }
func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}
func parsedURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || len(raw) > 2048 {
		return nil, errors.New("Invalid url")
	}
	return u, nil
}
func normalizedURL(raw string) string {
	u, err := parsedURL(raw)
	if err != nil {
		return ""
	}
	if u.Path == "" {
		u.Path = "/"
	}
	u.Scheme = strings.ToLower(u.Scheme)
	u.Host = strings.ToLower(u.Host)
	return u.String()
}
func post(ctx context.Context, client *http.Client, dest string, headers http.Header, body []byte, label string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, dest, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("%s request failed", label)
	}
	for key, values := range headers {
		for _, value := range values {
			req.Header.Add(key, value)
		}
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if errors.Is(err, egress.ErrBlocked) {
		return errutil.BadRequest("Local IPs not allowed as URL")
	}
	if err != nil {
		return fmt.Errorf("%s request failed", label)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("%s returned HTTP %d", label, res.StatusCode)
	}
	if _, err := io.Copy(io.Discard, res.Body); err != nil {
		return fmt.Errorf("%s response could not be read", label)
	}
	return nil
}
func postJSON(ctx context.Context, client *http.Client, dest string, headers http.Header, payload any, label string) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	return post(ctx, client, dest, headers, body, label)
}
func fallback(primary, other string) string {
	if primary != "" {
		return primary
	}
	return other
}
