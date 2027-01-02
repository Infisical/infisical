package service

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/slackwebhook"
)

type SlackUpdater interface {
	UpdateSlack(context.Context, string, string, string, string, slackwebhook.Payload) (SlackUpdateResult, error)
}
type SlackUpdateResult struct {
	Retry bool
	Error string
}
type Resolution struct {
	alerts *Service
	chat   SlackUpdater
}

func NewResolution(alerts *Service, chat SlackUpdater) *Resolution {
	return &Resolution{alerts: alerts, chat: chat}
}
func (r *Resolution) RememberSlack(ctx context.Context, in *models.AttachedSlackMessage, payload slackwebhook.Payload) error {
	c, err := r.alerts.cipher(ctx, models.Scope{OrgID: in.OrgID})
	if err != nil {
		return err
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	entry := *in
	encrypted, err := c.Encrypt(Config{"message": json.RawMessage(raw)})
	if err != nil {
		return err
	}
	entry.EncryptedMessage = encrypted
	return r.alerts.deps.Stores.SlackMessages().Create(ctx, models.NewSlackMessage(&entry))
}
func (r *Resolution) Resolve(ctx context.Context, scope models.Scope, kind string, targetIDs []string) ([]string, error) {
	s := r.alerts
	p := s.deps.Registry.Get(kind)
	if p == nil || p.MessageResolver == nil || len(targetIDs) == 0 {
		return nil, nil
	}
	st := s.deps.Stores.SlackMessages()
	messages, err := st.ListByTargets(ctx, scope.OrgID, kind, targetIDs, pgtx.Primary)
	if err != nil || len(messages) == 0 {
		return nil, err
	}
	if p.MessageResolver.Resolve == nil {
		return nil, errutil.NotImplemented("Alert message target resolution is not available")
	}
	var ids []string
	for _, row := range messages {
		ids = appendUnique(ids, row.Message.Record().TargetID)
	}
	resolutions, err := p.MessageResolver.Resolve(ctx, scope, ids)
	if err != nil {
		return nil, err
	}
	orgCipher, err := s.cipher(ctx, models.Scope{OrgID: scope.OrgID})
	if err != nil {
		return nil, err
	}
	ciphers := map[string]Cipher{"": orgCipher}
	var failures []string
	for _, row := range messages {
		record := row.Message.Record()
		resolution, ok := resolutions[record.TargetID]
		if !ok {
			continue
		}
		ref := record.SlackChannelID + "/" + record.MessageTS + ": "
		eligible, err := r.postsHere(ctx, row, ciphers)
		if err != nil {
			failures = append(failures, ref+"could not check the alert channel")
			continue
		}
		if eligible {
			original, err := decodeSlack(orgCipher, record.EncryptedMessage)
			if err == nil {
				if r.chat == nil {
					return failures, errutil.NotImplemented("Slack message updates are not available")
				}
				result, err := r.chat.UpdateSlack(ctx, record.OrgID, record.WorkflowIntegrationID, record.SlackChannelID, record.MessageTS, closedPayload(original, resolution))
				if err != nil {
					failures = append(failures, ref+err.Error())
					continue
				}
				if result.Retry {
					failures = append(failures, ref+result.Error)
					continue
				}
			} else {
				s.logger.WarnContext(ctx, "Stored Slack alert message could not be read", "messageId", record.ID)
			}
		}
		if err := st.DeleteByID(ctx, record.ID); err != nil {
			return failures, err
		}
	}
	return failures, nil
}
func (r *Resolution) postsHere(ctx context.Context, row store.MessageWithSource, ciphers map[string]Cipher) (bool, error) {
	m := row.Message.Record()
	var cipherText []byte
	var project *string
	if row.Message.IsDetached() {
		cipherText, project = m.DetachedEncryptedConfig, m.DetachedProjectID
	} else {
		source := row.Source
		if source == nil || !source.AlertEnabled || !source.ChannelEnabled || !source.IsMember {
			return false, nil
		}
		cipherText, project = source.ChannelEncryptedConfig, source.ChannelProjectID
	}
	if len(cipherText) == 0 {
		return false, nil
	}
	key := ""
	if project != nil {
		key = *project
	}
	cipher := ciphers[key]
	if cipher == nil {
		var err error
		cipher, err = r.alerts.cipher(ctx, models.Scope{OrgID: m.OrgID, ProjectID: project})
		if err != nil {
			return false, err
		}
		ciphers[key] = cipher
	}
	config, err := cipher.Decrypt(cipherText)
	if err != nil {
		return false, err
	}
	sender, err := r.alerts.sender(models.ChannelSlackApp)
	if err != nil {
		return false, err
	}
	config, valid := parseDestination(sender, config)
	if integration, _ := config["workflowIntegrationId"].(string); !valid || integration != m.WorkflowIntegrationID {
		return false, nil
	}
	data, err := json.Marshal(config["channels"])
	if err != nil {
		return false, err
	}
	var channels []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(data, &channels); err != nil {
		return false, err
	}
	return slices.ContainsFunc(channels, func(ch struct {
		ID string `json:"id"`
	}) bool {
		return ch.ID == m.SlackChannelID
	}), nil
}

func parseDestination(sender Sender, config Config) (Config, bool) {
	parsed, err := sender.Parse(config)
	return parsed, err == nil
}
func decodeSlack(cipher Cipher, data []byte) (slackwebhook.Payload, error) {
	var out slackwebhook.Payload
	c, err := cipher.Decrypt(data)
	if err != nil {
		return out, err
	}
	source := any(c)
	if msg := c["message"]; msg != nil {
		source = msg
	}
	raw, err := json.Marshal(source)
	if err != nil {
		return out, err
	}
	return out, json.Unmarshal(raw, &out)
}
func closedPayload(p slackwebhook.Payload, result MessageResolution) slackwebhook.Payload {
	label := upperFirst(strings.ReplaceAll(string(result.Outcome), "-", " "))
	note := label
	if !result.ResolvedAt.IsZero() {
		note += fmt.Sprintf(" · <!date^%d^{date_short_pretty} at {time}|%s>", result.ResolvedAt.Unix(), result.ResolvedAt.UTC().Format(time.RFC3339))
	}
	if result.ActorName != "" {
		note += " · " + escapeSlack(result.ActorName)
	}
	blocks := make([]slackwebhook.Block, 0, len(p.Blocks)+2)
	for _, b := range p.Blocks {
		if b.Type != "actions" {
			blocks = append(blocks, b)
		}
	}
	blocks = append(blocks, slackwebhook.Context(note))
	if result.Comment != "" {
		blocks = append(blocks, slackwebhook.Section(escapeSlack(result.Comment)))
	}
	p.Blocks = blocks
	p.Text = label + ": " + p.Text
	return p
}
func escapeSlack(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
}
