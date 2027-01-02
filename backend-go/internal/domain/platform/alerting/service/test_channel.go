package service

import (
	"context"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Cooldown interface {
	Claim(context.Context, string, string, models.ChannelType) (bool, int64, error)
}
type TestChannelInput struct {
	ResourceType                       string
	ProjectID, ResourceID, Description *string
	AlertID, ChannelID                 string
	Channel                            ChannelInput
}
type ChannelTestResult struct {
	Success                              bool
	Error                                string
	DeliveredTo                          int
	RetryAfterSeconds                    int64
	ProjectID, ChannelName, ResourceName *string
}

func same(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}
func (s *Service) TestChannel(ctx context.Context, actor *auth.Identity, in TestChannelInput) (ChannelTestResult, error) {
	result := ChannelTestResult{}
	p, err := s.deps.Registry.Require(in.ResourceType)
	if err != nil {
		return result, err
	}
	scope, err := p.project(ctx, ResourceScope{Scope: models.Scope{OrgID: actor.OrgID.String(), ProjectID: in.ProjectID}, ResourceID: in.ResourceID})
	if err != nil {
		return result, err
	}
	result.ProjectID = scope.ProjectID
	action := models.PermissionCreate
	if in.AlertID != "" {
		a, err := s.deps.Stores.Alerts().Find(ctx, in.AlertID, pgtx.Primary)
		if err != nil {
			return result, err
		}
		missing := errutil.NotFound("Alert with ID '%s' was not found in this scope", in.AlertID)
		if a == nil {
			return result, missing
		}
		r := a.Record()
		live, err := s.projectLive(ctx, r.ProjectID, pgtx.Primary)
		if err != nil {
			return result, err
		}
		if !live || r.OrgID != scope.OrgID || r.ResourceType != in.ResourceType || !same(r.ProjectID, scope.ProjectID) || !same(r.ResourceID, in.ResourceID) {
			return result, missing
		}
		if in.Description == nil {
			in.Description = r.Description
		}
		action = models.PermissionEdit
	}
	if err := p.permit(ctx, actor, action, scope); err != nil {
		return result, err
	}
	if p.AssertResourceInScope == nil {
		return result, errutil.NotImplemented("Alert resource scope is not available")
	}
	if err := p.AssertResourceInScope(ctx, scope); err != nil {
		return result, err
	}
	typ := in.Channel.Type
	if in.ChannelID == "" && p.AssertChannelTypesAllowed != nil {
		if err := p.AssertChannelTypesAllowed(ctx, scope.OrgID, []models.ChannelType{typ}); err != nil {
			return result, err
		}
	}
	sender, err := s.sender(typ)
	if err != nil {
		return result, err
	}
	config, previous, name, err := s.testConfig(ctx, actor, sender, scope.Scope, &in)
	if err != nil {
		return result, err
	}
	result.ChannelName = name
	if err := configPermission(ctx, sender, actor, config, previous); err != nil {
		return result, err
	}
	if err := assertGroupedAllowed(p, []ChannelInput{{Type: typ, Config: config}}); err != nil {
		return result, err
	}
	if grouped(typ, config) {
		if err := s.assertGrouping(ctx, actor, in.Channel.Recipients); err != nil {
			return result, err
		}
	}
	result.ResourceName, err = resourceName(ctx, p, &models.AlertRecord{Scope: scope.Scope, ResourceID: scope.ResourceID})
	if err != nil {
		return result, err
	}
	const testID = "test"
	var recipients []Recipient
	if typ.Directed() {
		rows := in.Channel.Recipients
		if p.RecipientPolicy.AllowEmailAddresses {
			if _, err := s.validateRecipients(ctx, scope.Scope, p.RecipientPolicy, rows); err != nil {
				return result, err
			}
		} else if err := models.AssertRecipientTypesAllowed(rows, models.RecipientRules{AllowProjectAdmins: p.RecipientPolicy.AllowProjectAdmins, AllowApprovers: p.RecipientPolicy.AllowApprovers}); err != nil {
			return result, err
		}
		byChannel, err := s.ResolveRecipients(ctx, recipientScope(scope.Scope, p.RecipientPolicy), map[string][]models.Recipient{testID: rows}, Approvers{})
		if err != nil {
			return result, err
		}
		recipients = byChannel[testID]
		recipients = recipients[:min(len(recipients), 10)]
		if len(recipients) == 0 {
			result.Error = "No " + string(typ) + " recipients could be resolved in this scope"
			onlyApprovers := len(rows) > 0
			for _, row := range rows {
				onlyApprovers = onlyApprovers && row.Type == models.PrincipalApprovers
			}
			if onlyApprovers {
				result.Error = "A test can't reach All approvers, since approvers are known only once a request needs them. Add a user or email address to test this channel."
			}
			return result, nil
		}
	}
	if s.deps.Cooldown == nil {
		return result, errutil.NotImplemented("Alert channel test cooldown is not available")
	}
	claimed, retry, err := s.deps.Cooldown.Claim(ctx, scope.OrgID, actor.ActorID.String(), typ)
	if err != nil {
		return result, err
	}
	if !claimed {
		result.RetryAfterSeconds = retry
		return result, nil
	}
	payload := Payload{Alert: PayloadAlert{ID: uuid.NewString(), Name: "Sample alert", OrgID: scope.OrgID, ProjectID: scope.ProjectID, ResourceType: "alert.channel.test", ViewURL: s.deps.SiteURL},
		EventKey: "alert.channel.test", EventLabel: "Test", WebhookType: "com.infisical.alert.channel.test", ResourceKind: "Channel", ResourceOwnerKind: "resource",
		Severity: "info", Summary: "This is a test notification from Infisical, showing how a real alert will look", Items: []Target{{ID: "sample", Title: "Sample item", Fields: []TargetField{{Label: "Detail", Value: "Sample value"}}}}}
	if p.SendsAlertDescription && in.Description != nil {
		payload.Alert.Description = strings.TrimSpace(*in.Description)
	}
	if p.WebhookSource != nil {
		if in.AlertID != "" {
			payload.Alert.ID = in.AlertID
		}
		payload.WebhookSource = p.WebhookSource(payload.Alert.ID, in.ResourceID)
		if payload.WebhookSource != "" {
			payload.Alert.ResourceID = in.ResourceID
		}
	}
	send := SendInput{Scope: scope.Scope, ChannelID: testID, Config: config, Payload: payload}
	if !typ.Directed() {
		sent, err := sender.Send(ctx, send)
		result.Success = err == nil && sent.Success
		if result.Success {
			result.DeliveredTo = 1
		}
		result.Error = deliveryError(sent, err)
	} else {
		for _, batch := range recipientBatches(config, recipients) {
			send.Recipients = batch
			sent, err := sender.Send(ctx, send)
			if err == nil && sent.Success {
				result.DeliveredTo += max(0, len(batch)-len(sent.RejectedRecipients))
			}
			if result.Error == "" {
				result.Error = deliveryError(sent, err)
			}
		}
		if result.DeliveredTo > 0 {
			result.Success = true
			result.Error = ""
			if n := len(recipients) - result.DeliveredTo; n > 0 {
				result.Error = fmt.Sprintf("%d of %d recipients didn't receive the test", n, len(recipients))
			}
		}
	}
	if !result.Success && result.Error == "" {
		result.Error = "Delivery failed"
	}
	return result, nil
}
func deliveryError(sent SendResult, err error) string {
	message := sent.Error
	if err != nil {
		message = err.Error()
	}
	runes := []rune(message)
	return string(runes[:min(len(runes), 500)])
}
func (s *Service) testConfig(ctx context.Context, actor *auth.Identity, sender Sender, scope models.Scope, in *TestChannelInput) (Config, Config, *string, error) {
	if in.ChannelID == "" {
		c, err := parseConfig(sender, in.Channel.Type, in.Channel.Config)
		return c, nil, nil, err
	}
	ch, err := s.deps.Stores.Channels().Find(ctx, in.ChannelID, pgtx.Replica)
	if err != nil {
		return nil, nil, nil, err
	}
	missing := errutil.NotFound("Channel with ID '%s' was not found in this scope", in.ChannelID)
	if ch == nil {
		return nil, nil, nil, missing
	}
	r := ch.Record()
	if r.OrgID != scope.OrgID || !same(r.ProjectID, scope.ProjectID) {
		return nil, nil, nil, missing
	}
	if r.Type != in.Channel.Type {
		return nil, nil, nil, errutil.BadRequest("Channel '%s' is a %s channel, not %s", r.ID, r.Type, in.Channel.Type)
	}
	owners, err := s.deps.Stores.Alerts().ListByChannel(ctx, r.ID, pgtx.Replica)
	if err != nil {
		return nil, nil, nil, err
	}
	if len(owners) == 0 {
		return nil, nil, nil, missing
	}
	for _, owner := range owners {
		a := owner.Record()
		if a.OrgID != scope.OrgID {
			return nil, nil, nil, missing
		}
		p, err := s.deps.Registry.Require(a.ResourceType)
		if err != nil {
			return nil, nil, nil, err
		}
		if err := p.permit(ctx, actor, models.PermissionEdit, scopeOf(&a)); err != nil {
			return nil, nil, nil, err
		}
	}
	cipher, err := s.cipher(ctx, r.Scope)
	if err != nil {
		return nil, nil, nil, err
	}
	old, err := cipher.Decrypt(r.EncryptedConfig)
	if err != nil {
		return nil, nil, nil, err
	}
	incoming := in.Channel.Config
	if incoming == nil {
		incoming = Config{}
	}
	merged, err := mergeConfig(sender, incoming, old)
	if err != nil {
		return nil, nil, nil, err
	}
	config, err := parseConfig(sender, r.Type, merged)
	return config, old, &r.Name, err
}
