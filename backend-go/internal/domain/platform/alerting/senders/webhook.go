package senders

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/alerting/service"
	"github.com/infisical/api/internal/platform/errutil"
)

type webhookSender struct {
	client           *http.Client
	allowHTTP, cloud bool
	now              func() time.Time
}
type header struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

var headerValue = regexp.MustCompile(`^[\t\x20-\x7e\x80-\xff]*$`)
var headerName = regexp.MustCompile("^[A-Za-z0-9!#$%&'*+.^_\x60|~-]+$")

func validHeaderValue(s string) bool { return headerValue.MatchString(s) }
func validHeaderName(s string) bool {
	if len(s) > 128 || !headerName.MatchString(s) {
		return false
	}
	switch strings.ToLower(s) {
	case "authorization", "content-type", "content-length", "host", "transfer-encoding", "x-infisical-signature", "connection", "cookie":
		return false
	default:
		return true
	}
}

var authSecrets = map[string]string{"bearer": "authCredentials", "basic": "basicPassword", "header": "authHeaderValue"}

func (webhookSender) SecretFields() []string {
	return []string{"signingSecret", "authCredentials", "basicPassword", "authHeaderValue"}
}
func (webhookSender) AssertStoredSecretsReusable(in, old service.Config) error {
	field := authSecrets[text(in, "authType")]
	next := normalizedURL(text(in, "url"))
	if field != "" && text(in, field) == "" && old[field] != nil && next != "" && next != normalizedURL(text(old, "url")) {
		return errutil.BadRequest("Enter the authentication credentials again because the webhook URL changed. Saved credentials are only sent to the URL they were saved with")
	}
	return nil
}
func (s webhookSender) Parse(c service.Config) (service.Config, error) {
	raw := text(c, "url")
	u, err := parsedURL(raw)
	if err != nil {
		return nil, err
	}
	if u.User != nil {
		return nil, errutil.BadRequest("Webhook URL must not contain credentials")
	}
	isAllowedURL := strings.HasPrefix(raw, "https://") || (s.allowHTTP && strings.HasPrefix(raw, "http://"))
	if !isAllowedURL {
		message := "Webhook URL must use HTTPS."
		if !s.cloud {
			message += " If you are self-hosting, you can allow HTTP webhook URLs by setting the 'ALERT_WEBHOOK_ALLOW_HTTP' environment variable to 'true' on your instance."
		}
		return nil, errutil.BadRequest("%s", message)
	}
	out := service.Config{"url": raw}
	if secret, ok := c["signingSecret"]; ok {
		if value, valid := secret.(string); secret != nil && (!valid || len(value) > 256) {
			return nil, errutil.BadRequest("Invalid signing secret")
		}
		out["signingSecret"] = secret
	}
	data, err := json.Marshal(c["headers"])
	if err != nil {
		return nil, err
	}
	var headers []header
	if err := json.Unmarshal(data, &headers); err != nil {
		return nil, errutil.BadRequest("Invalid webhook headers")
	}
	if len(headers) > 20 {
		return nil, errutil.BadRequest("A webhook channel can have at most 20 headers")
	}
	seen := map[string]bool{}
	size := 0
	for i := range headers {
		h := &headers[i]
		h.Key = strings.TrimSpace(h.Key)
		if !validHeaderName(h.Key) || !validHeaderValue(h.Value) {
			return nil, errutil.BadRequest("Invalid webhook header")
		}
		key := strings.ToLower(h.Key)
		if seen[key] {
			return nil, errutil.BadRequest("Header names must be unique")
		}
		seen[key] = true
		size += len(h.Key) + len(h.Value)
	}
	if headers != nil {
		out["headers"] = headers
	}
	typ := text(c, "authType")
	switch typ {
	case "":
	case "bearer":
		token := text(c, "authCredentials")
		if token == "" || !validHeaderValue(token) {
			return nil, errutil.BadRequest("Enter a token for bearer authentication")
		}
		out["authCredentials"] = token
		size += len(token)
	case "basic":
		user, password := text(c, "basicUsername"), text(c, "basicPassword")
		if user == "" || len(user) > 256 || strings.Contains(user, ":") {
			return nil, errutil.BadRequest("Enter a username for basic authentication")
		}
		if password == "" || len(password) > 256 {
			return nil, errutil.BadRequest("Enter a password for basic authentication")
		}
		out["basicUsername"], out["basicPassword"] = user, password
		size += len(user) + len(password)
	case "header":
		name, key := strings.TrimSpace(text(c, "authHeaderName")), text(c, "authHeaderValue")
		if !validHeaderName(name) || key == "" || !validHeaderValue(key) {
			return nil, errutil.BadRequest("Enter a valid header name and API key for API key authentication")
		}
		if seen[strings.ToLower(name)] {
			return nil, errutil.BadRequest("Header '%s' is already set by Authentication", name)
		}
		out["authHeaderName"], out["authHeaderValue"] = name, key
		size += len(name) + len(key)
	default:
		return nil, errutil.BadRequest("Invalid webhook authentication type")
	}
	if typ != "" {
		out["authType"] = typ
	}
	if size > 4096 {
		return nil, errutil.BadRequest("Authentication and custom headers can add up to at most 4096 characters")
	}
	return out, nil
}
func (s webhookSender) Send(ctx context.Context, in service.SendInput) (service.SendResult, error) {
	c, err := s.Parse(in.Config)
	if err != nil {
		return service.SendResult{}, err
	}
	now := s.now()
	body, err := json.Marshal(webhookPayload(in.Payload, now))
	if err != nil {
		return service.SendResult{}, err
	}
	headers := http.Header{}
	if values, ok := c["headers"].([]header); ok {
		for _, h := range values {
			headers.Set(h.Key, h.Value)
		}
	}
	switch text(c, "authType") {
	case "bearer":
		headers.Set("Authorization", "Bearer "+text(c, "authCredentials"))
	case "basic":
		req := http.Request{Header: headers}
		req.SetBasicAuth(text(c, "basicUsername"), text(c, "basicPassword"))
	case "header":
		headers.Set(text(c, "authHeaderName"), text(c, "authHeaderValue"))
	}
	if secret := text(c, "signingSecret"); secret != "" {
		timestamp := now.UnixMilli()
		hash := hmac.New(sha256.New, []byte(secret))
		_, _ = fmt.Fprintf(hash, "%d.%s", timestamp, body)
		headers.Set("x-infisical-signature", fmt.Sprintf("t=%d,v1=%x", timestamp, hash.Sum(nil)))
	}
	err = post(ctx, s.client, text(c, "url"), headers, body, "Webhook")
	return service.SendResult{Success: err == nil}, err
}
func webhookPayload(p service.Payload, now time.Time) map[string]any {
	source := p.WebhookSource
	if source == "" {
		source = "/alerts/" + p.Alert.ID
		if p.Alert.ProjectID != nil && *p.Alert.ProjectID != "" {
			source = "/projects/" + *p.Alert.ProjectID + source
		}
	}
	alert := map[string]any{"id": p.Alert.ID, "name": p.Alert.Name, "resourceType": p.Alert.ResourceType}
	if p.Alert.ResourceID != nil && *p.Alert.ResourceID != "" {
		alert["resourceId"] = *p.Alert.ResourceID
	}
	if p.Alert.Condition != "" {
		alert["condition"] = p.Alert.Condition
	}
	if p.Alert.Description != "" {
		alert["description"] = p.Alert.Description
	}
	items := p.Items
	if items == nil {
		items = []service.Target{}
	}
	return map[string]any{"specversion": "1.0", "type": p.WebhookType, "source": source, "id": uuid.NewString(),
		"time": now.UTC().Format("2006-01-02T15:04:05.000Z"), "datacontenttype": "application/json", "subject": p.EventKey,
		"data": map[string]any{"alert": alert, "items": items, "metadata": map[string]any{"totalItems": len(items), "viewUrl": p.Alert.ViewURL}}}
}
