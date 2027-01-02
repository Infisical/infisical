package service

import (
	"context"
	"maps"
	"slices"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Cipher interface {
	Encrypt(Config) ([]byte, error)
	Decrypt([]byte) (Config, error)
}
type Ciphers interface {
	ForScope(context.Context, models.Scope) (Cipher, error)
}
type GroupingPermission interface {
	AssertMayGroupRecipients(context.Context, *auth.Identity, bool) error
}

type channelScope struct {
	actor   *auth.Identity
	scope   models.Scope
	creator models.Creator
	policy  RecipientPolicy
	cipher  Cipher
}
type channelChange struct {
	id                 string
	name               *string
	enabled            *bool
	config             []byte
	hasConfig          bool
	integration        *string
	changedIntegration bool
	recipients         *models.Recipients
}

func (c *channelChange) apply(ch *models.Channel) error {
	if c.name != nil {
		ch.Rename(*c.name)
	}
	if c.enabled != nil {
		if *c.enabled {
			ch.Enable()
		} else {
			ch.Disable()
		}
	}
	if c.hasConfig {
		integration := c.integration
		if !c.changedIntegration {
			integration = ch.Record().WorkflowIntegrationID
		}
		ch.ChangeConfig(c.config, integration)
	}
	if c.recipients != nil {
		return ch.ReplaceRecipients(*c.recipients)
	}
	return nil
}
func (s *Service) sender(kind models.ChannelType) (Sender, error) {
	sender := s.deps.Senders[kind]
	if sender == nil {
		return nil, errutil.BadRequest("Unknown channel type '%s'", kind)
	}
	return sender, nil
}
func parseConfig(sender Sender, kind models.ChannelType, config Config) (Config, error) {
	if config == nil {
		config = Config{}
	}
	parsed, err := sender.Parse(config)
	if err != nil {
		return nil, errutil.BadRequest("Invalid %s channel config: %s", kind, err)
	}
	return parsed, nil
}
func grouped(kind models.ChannelType, config Config) bool {
	return kind == models.ChannelEmail && config["sendOneEmailToAllRecipients"] == true
}
func (s *Service) assertGrouping(ctx context.Context, actor *auth.Identity, rows []models.Recipient) error {
	named, group := false, false
	for _, row := range rows {
		named = named || row.Type != models.PrincipalEmail
		group = group || row.Type == models.PrincipalGroup
	}
	if !named {
		return nil
	}
	if s.deps.Grouping == nil {
		return errutil.NotImplemented("Alert recipient grouping permissions are not available")
	}
	return s.deps.Grouping.AssertMayGroupRecipients(ctx, actor, group)
}
func configPermission(ctx context.Context, sender Sender, actor *auth.Identity, next, previous Config) error {
	if check, ok := sender.(ConfigPermission); ok {
		return check.AssertMayUseConfig(ctx, actor, next, previous)
	}
	return nil
}
func (s *Service) createChannel(ctx context.Context, in *ChannelInput, scope channelScope) (*models.Channel, error) {
	sender, err := s.sender(in.Type)
	if err != nil {
		return nil, err
	}
	if err := models.AssertRecipientsFit(in.Type, models.RestoreRecipients(in.Recipients)); err != nil {
		return nil, err
	}
	config, err := parseConfig(sender, in.Type, in.Config)
	if err != nil {
		return nil, err
	}
	if err := configPermission(ctx, sender, scope.actor, config, nil); err != nil {
		return nil, err
	}
	var integration *string
	if dest, ok := sender.(DestinationChecker); ok {
		if err := dest.AssertConfigInScope(ctx, scope.scope.OrgID, config); err != nil {
			return nil, err
		}
		if id := dest.WorkflowIntegrationID(config); id != "" {
			integration = &id
		}
	}
	recipients, err := s.validateRecipients(ctx, scope.scope, scope.policy, in.Recipients)
	if err != nil {
		return nil, err
	}
	if grouped(in.Type, config) {
		if err := s.assertGrouping(ctx, scope.actor, in.Recipients); err != nil {
			return nil, err
		}
	}
	encrypted, err := scope.cipher.Encrypt(config)
	if err != nil {
		return nil, err
	}
	name := ""
	if in.Name != nil {
		name = *in.Name
	}
	return models.NewChannel(&models.ChannelRecord{Scope: scope.scope, Creator: scope.creator, Name: name, Type: in.Type,
		EncryptedConfig: encrypted, WorkflowIntegrationID: integration, Recipients: recipients.Records()}, in.Enabled)
}
func mergeConfig(sender Sender, in, stored Config) (Config, error) {
	if check, ok := sender.(SecretReuseChecker); ok {
		if err := check.AssertStoredSecretsReusable(in, stored); err != nil {
			return nil, err
		}
	}
	next := maps.Clone(in)
	for _, key := range sender.SecretFields() {
		if _, sent := next[key]; !sent {
			if v, ok := stored[key]; ok {
				next[key] = v
			}
		}
	}
	return next, nil
}
func (s *Service) changeChannel(ctx context.Context, in *ChannelInput, ch *models.Channel, scope channelScope) (channelChange, error) {
	old := ch.Record()
	change := channelChange{id: old.ID, name: in.Name, enabled: in.Enabled}
	if in.Type != "" && in.Type != old.Type {
		return change, errutil.BadRequest("Channel '%s' is a %s channel and its type cannot be changed to %s", old.ID, old.Type, in.Type)
	}
	sender, err := s.sender(old.Type)
	if err != nil {
		return change, err
	}
	stored, err := scope.cipher.Decrypt(old.EncryptedConfig)
	if err != nil {
		return change, err
	}
	final := stored
	if in.Config != nil {
		merged, err := mergeConfig(sender, in.Config, stored)
		if err != nil {
			return change, err
		}
		final, err = parseConfig(sender, old.Type, merged)
		if err != nil {
			return change, err
		}
		if err := configPermission(ctx, sender, scope.actor, final, stored); err != nil {
			return change, err
		}
		if dest, ok := sender.(DestinationChecker); ok {
			if id := dest.WorkflowIntegrationID(final); id != dest.WorkflowIntegrationID(stored) {
				if err := dest.AssertConfigInScope(ctx, scope.scope.OrgID, final); err != nil {
					return change, err
				}
				change.changedIntegration = true
				if id != "" {
					change.integration = &id
				}
			}
		}
		change.config, err = scope.cipher.Encrypt(final)
		if err != nil {
			return change, err
		}
		change.hasConfig = true
	}
	if in.Recipients != nil {
		if err := models.AssertRecipientsFit(old.Type, models.RestoreRecipients(in.Recipients)); err != nil {
			return change, err
		}
		validated, err := s.validateRecipients(ctx, scope.scope, scope.policy, in.Recipients)
		if err != nil {
			return change, err
		}
		change.recipients = &validated
	}
	if grouped(old.Type, final) {
		rows := in.Recipients
		if rows == nil {
			rows = old.Recipients
		}
		if !grouped(old.Type, stored) || slices.ContainsFunc(rows, func(r models.Recipient) bool {
			return !slices.ContainsFunc(old.Recipients, func(o models.Recipient) bool { return o.Key() == r.Key() })
		}) {
			if err := s.assertGrouping(ctx, scope.actor, rows); err != nil {
				return change, err
			}
		}
	}
	return change, nil
}
func (s *Service) channelViews(channels []*models.Channel, cipher Cipher) ([]ChannelView, error) {
	out := make([]ChannelView, 0, len(channels))
	for _, c := range channels {
		r := c.Record()
		config, err := cipher.Decrypt(r.EncryptedConfig)
		if err != nil {
			return nil, err
		}
		redacted := Config{}
		if sender := s.deps.Senders[r.Type]; sender != nil {
			for k, v := range config {
				if !slices.Contains(sender.SecretFields(), k) {
					redacted[k] = v
				}
			}
			for _, key := range sender.SecretFields() {
				value, _ := config[key].(string)
				redacted["has"+upperFirst(key)] = value != ""
			}
		}
		out = append(out, ChannelView{ID: r.ID, Name: r.Name, Type: r.Type, Enabled: r.Enabled, Config: redacted, Recipients: append([]models.Recipient{}, r.Recipients...), CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt})
	}
	return out, nil
}
