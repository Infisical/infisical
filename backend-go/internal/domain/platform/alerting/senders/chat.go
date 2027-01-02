package senders

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/slackwebhook"
)

type ChatDelivery interface {
	PostSlack(context.Context, string, string, []string, slackwebhook.Payload) (bool, []SlackOutcome, error)
	PostTeams(context.Context, string, string, string, []string, map[string]any) (service.SendResult, error)
}
type SlackOutcome struct {
	ChannelID, MessageID, Failure, ProviderError string
	Delivered                                    bool
}
type SlackIntegration interface {
	AssertMayUseSlack(context.Context, *auth.Identity) error
	SlackExists(context.Context, string, string) (bool, error)
}
type MessageRecorder interface {
	RememberSlack(context.Context, *models.AttachedSlackMessage, slackwebhook.Payload) error
}

type incomingSender struct {
	client      *http.Client
	label, host string
	payload     func(service.Payload) any
}

func (incomingSender) SecretFields() []string { return []string{"webhookUrl"} }
func (s incomingSender) Parse(c service.Config) (service.Config, error) {
	raw := text(c, "webhookUrl")
	u, err := parsedURL(raw)
	if err != nil {
		return nil, err
	}
	if u.Scheme != "https" {
		return nil, errors.New(s.label + " webhook URL must use HTTPS")
	}
	if s.host != "" && !strings.EqualFold(u.Hostname(), s.host) {
		return nil, errors.New(s.label + " webhook URL must be from " + s.host)
	}
	return service.Config{"webhookUrl": raw}, nil
}
func (s incomingSender) Send(ctx context.Context, in service.SendInput) (service.SendResult, error) {
	config, err := s.Parse(in.Config)
	if err != nil {
		return service.SendResult{}, err
	}
	err = postJSON(ctx, s.client, text(config, "webhookUrl"), nil, s.payload(in.Payload), s.label)
	return service.SendResult{Success: err == nil}, err
}
func SlackPayload(p service.Payload) slackwebhook.Payload {
	header := p.ResourceKind + " " + p.EventLabel + " Alert: " + p.Alert.Name
	fallback := header + " - " + p.Summary
	blocks := []slackwebhook.Block{slackwebhook.Section(slackText(p.Summary))}
	if p.Alert.Description != "" {
		fallback += "\n" + p.Alert.Description
		emoji := true
		blocks = append(blocks, slackwebhook.Block{Type: "section", Text: &slackwebhook.Text{Type: "plain_text", Text: p.Alert.Description, Emoji: &emoji}})
	}
	items := p.Items[:min(len(p.Items), 2)]
	for i, item := range items {
		title := slackText(item.Title)
		if title == "" {
			title = "N/A"
		}
		if url := slackURL(item.URL); url != "" {
			title = "<" + url + "|" + title + ">"
		}
		fields := []string{"*Name:*\n" + title}
		if item.Identifier != "" {
			fields = append(fields, "*Identifier:*\n"+slackText(item.Identifier))
		}
		for _, field := range item.Fields {
			fields = append(fields, "*"+slackText(field.Label)+":*\n"+slackText(field.Value))
		}
		blocks = append(blocks, slackwebhook.FieldsSection(fields...))
		if i < len(items)-1 {
			blocks = append(blocks, slackwebhook.Divider())
		}
	}
	if remaining := len(p.Items) - len(items); remaining > 0 {
		blocks = append(blocks, slackwebhook.Context(fmt.Sprintf("_+%d more..._", remaining)))
	}
	if url := slackURL(p.Alert.ViewURL); url != "" {
		blocks = append(blocks, slackwebhook.Actions("", slackwebhook.Button{Text: "View in Infisical", URL: url, Style: slackwebhook.ButtonPrimary}))
	}
	color := map[string]string{"critical": "#da3633", "error": "#da3633", "warning": "#f0b429", "info": "#1f6feb"}[p.Severity]
	return slackwebhook.Payload{Text: slackText(fallback), Blocks: []slackwebhook.Block{slackwebhook.Header(header)}, Attachments: []slackwebhook.Attachment{{Color: color, Blocks: blocks}}}
}
func slackText(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", "|", "&#124;").Replace(s)
}
func slackURL(raw string) string {
	u, err := parsedURL(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil {
		return ""
	}
	return strings.NewReplacer("<", "%3C", ">", "%3E", "|", "%7C").Replace(u.String())
}

type teamsSender struct {
	client *http.Client
	chat   ChatDelivery
}

func (teamsSender) SecretFields() []string { return []string{"webhookUrl"} }
func (s teamsSender) Parse(c service.Config) (service.Config, error) {
	if text(c, "workflowIntegrationId") != "" {
		if uuid.Validate(text(c, "workflowIntegrationId")) != nil || text(c, "teamId") == "" || text(c, "channelId") == "" {
			return nil, errors.New("select a Teams integration, team and channel")
		}
		return service.Config{"workflowIntegrationId": text(c, "workflowIntegrationId"), "teamId": text(c, "teamId"), "channelId": text(c, "channelId")}, nil
	}
	return incomingSender{label: "Microsoft Teams"}.Parse(c)
}
func (s teamsSender) Send(ctx context.Context, in service.SendInput) (service.SendResult, error) {
	c, err := s.Parse(in.Config)
	if err != nil {
		return service.SendResult{}, err
	}
	card := teamsCard(in.Payload)
	if id := text(c, "workflowIntegrationId"); id != "" {
		if s.chat == nil {
			return service.SendResult{}, errutil.NotImplemented("Teams chat delivery is not available")
		}
		return s.chat.PostTeams(ctx, in.OrgID, id, text(c, "teamId"), []string{text(c, "channelId")}, card)
	}
	data := map[string]any{"type": "message", "attachments": []map[string]any{{"contentType": "application/vnd.microsoft.card.adaptive", "content": card}}}
	err = postJSON(ctx, s.client, text(c, "webhookUrl"), nil, data, "Microsoft Teams")
	return service.SendResult{Success: err == nil}, err
}
func teamsCard(p service.Payload) map[string]any {
	body := []map[string]any{{"type": "TextBlock", "text": p.ResourceKind + " " + p.EventLabel + " Alert", "weight": "Bolder", "size": "Large", "wrap": true},
		{"type": "TextBlock", "text": p.Summary, "wrap": true}}
	if p.Alert.Description != "" {
		body = append(body, map[string]any{"type": "TextBlock", "text": p.Alert.Description, "wrap": true})
	}
	for _, item := range p.Items[:min(len(p.Items), 20)] {
		body = append(body, map[string]any{"type": "TextBlock", "text": item.Title, "wrap": true})
	}
	card := map[string]any{"type": "AdaptiveCard", "version": "1.4", "body": body, "$schema": "http://adaptivecards.io/schemas/adaptive-card.json"}
	if p.Alert.ViewURL != "" {
		card["actions"] = []map[string]string{{"type": "Action.OpenUrl", "title": "View in Infisical", "url": p.Alert.ViewURL}}
	}
	return card
}

type slackApp struct {
	logger   *slog.Logger
	chat     ChatDelivery
	access   SlackIntegration
	messages MessageRecorder
}
type slackChannel struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

var slackID = regexp.MustCompile(`^[CG][A-Z0-9]{1,31}$`)

func (slackApp) SecretFields() []string { return nil }
func (s slackApp) WorkflowIntegrationID(c service.Config) string {
	return text(c, "workflowIntegrationId")
}
func (s slackApp) Parse(c service.Config) (service.Config, error) {
	id := s.WorkflowIntegrationID(c)
	if uuid.Validate(id) != nil {
		return nil, errors.New("select a Slack integration")
	}
	raw, err := json.Marshal(c["channels"])
	if err != nil {
		return nil, err
	}
	var channels []slackChannel
	if err := json.Unmarshal(raw, &channels); err != nil {
		return nil, errors.New("invalid Slack channels")
	}
	if len(channels) == 0 {
		return nil, errors.New("select at least one Slack channel")
	}
	if len(channels) > models.MaxSlackAppChannels {
		return nil, errors.New("select at most 20 Slack channels")
	}
	seen := make(map[string]bool, len(channels))
	for i := range channels {
		c := &channels[i]
		c.ID = strings.TrimSpace(c.ID)
		c.Name = strings.TrimSpace(c.Name)
		if !slackID.MatchString(c.ID) {
			return nil, errors.New("enter a Slack channel ID, such as C0123ABCD")
		}
		if len(c.Name) == 0 || len(c.Name) > 80 {
			return nil, errors.New("invalid Slack channel name")
		}
		if seen[c.ID] {
			return nil, errors.New("each Slack channel can only be selected once")
		}
		seen[c.ID] = true
	}
	return service.Config{"workflowIntegrationId": id, "channels": channels}, nil
}
func (s slackApp) AssertMayUseConfig(ctx context.Context, actor *auth.Identity, c, old service.Config) error {
	if s.WorkflowIntegrationID(c) == s.WorkflowIntegrationID(old) {
		return nil
	}
	if s.access == nil {
		return errutil.NotImplemented("Slack integration permissions are not available")
	}
	return s.access.AssertMayUseSlack(ctx, actor)
}
func (s slackApp) AssertConfigInScope(ctx context.Context, org string, c service.Config) error {
	if s.access == nil {
		return errutil.NotImplemented("Slack integration lookup is not available")
	}
	id := s.WorkflowIntegrationID(c)
	exists, err := s.access.SlackExists(ctx, org, id)
	if err != nil {
		return err
	}
	if !exists {
		return errutil.BadRequest("Slack integration with ID '%s' was not found in this organization", id)
	}
	return nil
}
func (s slackApp) Send(ctx context.Context, in service.SendInput) (service.SendResult, error) {
	c, err := s.Parse(in.Config)
	if err != nil {
		return service.SendResult{}, err
	}
	if s.chat == nil {
		return service.SendResult{}, errutil.NotImplemented("Slack chat delivery is not available")
	}
	channels := c["channels"].([]slackChannel)
	ids := make([]string, 0, len(channels))
	names := map[string]string{}
	for _, ch := range channels {
		ids = append(ids, ch.ID)
		names[ch.ID] = ch.Name
	}
	integration := s.WorkflowIntegrationID(c)
	msg := SlackPayload(in.Payload)
	missing, results, err := s.chat.PostSlack(ctx, in.OrgID, integration, ids, msg)
	if err != nil {
		return service.SendResult{}, err
	}
	if missing {
		return service.SendResult{Error: "The Slack integration this channel posts through no longer exists. Edit the alert and select another Slack integration."}, nil
	}
	result := service.SendResult{}
	var messages []string
	for _, out := range results {
		if !out.Delivered {
			msg := slackFailure(out, fallback(names[out.ChannelID], out.ChannelID))
			if !slices.Contains(messages, msg) {
				messages = append(messages, msg)
			}
			continue
		}
		result.Success = true
		if s.messages != nil && in.AlertID != nil && in.Payload.ResolvableTargetID != "" && out.MessageID != "" {
			if err := s.messages.RememberSlack(ctx, &models.AttachedSlackMessage{OrgID: in.OrgID, AlertID: *in.AlertID, AlertChannelID: in.ChannelID,
				WorkflowIntegrationID: integration, SlackChannelID: out.ChannelID, MessageTS: out.MessageID, ResourceType: in.Payload.Alert.ResourceType, TargetID: in.Payload.ResolvableTargetID}, msg); err != nil {
				s.logger.ErrorContext(ctx, "Failed to store Slack alert message for a later update", "alertId", *in.AlertID, "channelId", in.ChannelID)
			}
		}
	}
	result.Error = strings.Join(messages, " ")
	return result, nil
}
func slackFailure(out SlackOutcome, name string) string {
	switch out.Failure {
	case "not-in-channel":
		return "The Infisical app isn't in #" + name + ". Add it to the channel in Slack, then try again."
	case "channel-not-found":
		return "#" + name + " was not found. It may have been deleted, or it's a private channel the Infisical app isn't in."
	case "archived":
		return "#" + name + " is archived."
	case "auth-rejected":
		return "Slack rejected the integration's access token. Reconnect the Slack integration under Integrations > Workflow Integrations in your organization."
	case "rate-limited":
		return "Slack rate limited the message to #" + name + "."
	case "unreachable":
		return "Could not reach Slack to post to #" + name + "."
	default:
		if out.ProviderError != "" {
			return "Slack refused the message to #" + name + " (" + out.ProviderError + ")."
		}
		return "Failed to post to #" + name + "."
	}
}
