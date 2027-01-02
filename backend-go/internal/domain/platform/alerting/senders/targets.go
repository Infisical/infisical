package senders

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/service"
	"github.com/infisical/api/internal/platform/pagerduty"
)

const incidentSourceError = "Enter the HTTPS URL of an incident.io HTTP alert source, like https://api.incident.io/v2/alert_events/http/<source-id>"

var incidentPath = regexp.MustCompile(`^/v2/alert_events/http/[A-Za-z0-9]{1,64}$`)

type targetSender struct {
	client   *http.Client
	incident bool
	now      func() time.Time
}

func (s targetSender) SecretFields() []string {
	if s.incident {
		return []string{"token"}
	}
	return []string{"integrationKey"}
}
func (targetSender) MaxTargetsPerRun() int { return 10 }
func (s targetSender) Parse(c service.Config) (service.Config, error) {
	if !s.incident {
		key := text(c, "integrationKey")
		if !pagerduty.IsIntegrationKey(key) {
			return nil, errors.New(pagerduty.IntegrationKeyError)
		}
		return service.Config{"integrationKey": key}, nil
	}
	raw := strings.TrimSpace(text(c, "url"))
	dest, err := parsedURL(raw)
	if err == nil && dest.Query().Has("token") {
		return nil, errors.New("enter the alert source token in the Token field; don't put it in the URL")
	}
	if err != nil || dest.Scheme != "https" || dest.Host != "api.incident.io" || dest.User != nil || dest.RawQuery != "" || dest.ForceQuery || dest.Fragment != "" || !incidentPath.MatchString(dest.EscapedPath()) {
		return nil, errors.New(incidentSourceError)
	}
	token := strings.TrimSpace(text(c, "token"))
	if token == "" {
		return nil, errors.New("enter the alert source token")
	}
	if len(token) > 4096 || !validHeaderValue(token) {
		return nil, errors.New("invalid alert source token")
	}
	return service.Config{"url": raw, "token": token}, nil
}
func (s targetSender) AssertStoredSecretsReusable(in, old service.Config) error {
	if s.incident && text(in, "token") == "" && text(old, "token") != "" {
		next := normalizedURL(text(in, "url"))
		if next != "" && next != normalizedURL(text(old, "url")) {
			return errors.New("enter the alert source token again because the URL changed")
		}
	}
	return nil
}
func (s targetSender) Send(ctx context.Context, in service.SendInput) (service.SendResult, error) {
	config, err := s.Parse(in.Config)
	if err != nil {
		return service.SendResult{}, err
	}
	out := service.SendResult{}
	for _, item := range in.Payload.Items {
		var err error
		if s.incident {
			headers := http.Header{"Authorization": []string{"Bearer " + text(config, "token")}}
			err = postJSON(ctx, s.client, text(config, "url"), headers, incidentEvent(in.Payload, item), "incident.io")
		} else {
			err = postJSON(ctx, s.client, "https://events.pagerduty.com/v2/enqueue", nil, pagerDutyEvent(in.Payload, item, text(config, "integrationKey"), s.now()), "PagerDuty")
		}
		result := service.TargetResult{ID: item.ID, Success: err == nil}
		if err != nil {
			result.Error = err.Error()
			if out.Error == "" {
				out.Error = result.Error
			}
		} else {
			out.Success = true
		}
		out.TargetResults = append(out.TargetResults, result)
	}
	return out, nil
}
func fields(item service.Target) map[string]string {
	fields := make(map[string]string, len(item.Fields))
	for _, field := range item.Fields {
		fields[field.Label] = field.Value
	}
	return fields
}
func incidentEvent(p service.Payload, item service.Target) map[string]any {
	metadata := fields(item)
	delete(metadata, "")
	metadata["alert_name"] = p.Alert.Name
	metadata["event"] = p.EventKey
	title := item.Title
	if item.Identifier != "" {
		if title == "" {
			title = item.Identifier
		} else {
			title += " (" + item.Identifier + ")"
		}
	}
	description := title
	if p.Alert.Description != "" {
		description = p.Alert.Description
		if title != "" {
			description += "\n\n" + title
		}
	}
	out := map[string]any{"title": truncate(fallback(item.Summary, p.Summary+" — "+item.Title), 1024),
		"deduplication_key": p.Alert.ID + ":" + item.ID, "status": "firing", "source_url": fallback(item.URL, p.Alert.ViewURL), "metadata": metadata}
	if description != "" {
		out["description"] = truncate(description, 4096)
	}
	return out
}
func pagerDutyEvent(p service.Payload, item service.Target, key string, now time.Time) map[string]any {
	group := p.Alert.OrgID
	if p.Alert.ProjectID != nil {
		group = *p.Alert.ProjectID
	}
	detail := map[string]any{"alert_name": p.Alert.Name, "title": fallback(item.Title, "N/A"), "fields": fields(item), "view_url": p.Alert.ViewURL}
	for k, v := range map[string]string{"description": p.Alert.Description, "condition": p.Alert.Condition, "identifier": item.Identifier} {
		if v != "" {
			detail[k] = v
		}
	}
	return map[string]any{"routing_key": key, "event_action": "trigger", "dedup_key": p.Alert.ID + ":" + item.ID,
		"payload": map[string]any{"summary": truncate(fallback(item.Summary, p.Summary+" — "+item.Title), 1024), "severity": fallback(item.Severity, p.Severity),
			"source": "infisical-" + p.Alert.ResourceType, "timestamp": now.UTC().Format("2006-01-02T15:04:05.000Z"), "component": p.ResourceKind, "group": group, "class": p.EventKey, "custom_details": detail},
		"links": []map[string]string{{"href": p.Alert.ViewURL, "text": "View in Infisical"}}}
}
