package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type RecipientReplacement struct {
	Type       models.ChannelType
	Recipients []models.Recipient
}

func (s *Service) PrepareForResource(ctx context.Context, actor *auth.Identity, in CreateInput, replace *RecipientReplacement) (*PreparedAlert, error) {
	var alerts []*models.Alert
	if present(in.ResourceID) {
		var err error
		alerts, err = s.deps.Stores.Alerts().ListBySelector(ctx, store.Selector{ResourceType: in.ResourceType, ResourceIDs: []string{*in.ResourceID}}, pgtx.Primary)
		if err != nil {
			return nil, err
		}
	}
	var existing []*models.Channel
	if len(alerts) > 0 {
		var err error
		existing, err = s.deps.Stores.Channels().ListByAlert(ctx, alerts[0].ID(), pgtx.Primary)
		if err != nil {
			return nil, err
		}
	}
	if replace != nil {
		in.Channels = channelsWithRecipients(existing, replace)
	}
	if len(alerts) == 0 {
		in.Condition = []byte("null")
		plan, _, _, err := s.prepareCreate(ctx, actor, &in)
		return plan, err
	}
	p, err := s.deps.Registry.Require(in.ResourceType)
	if err != nil {
		return nil, err
	}
	plan, _, err := s.prepareUpdate(ctx, actor, alerts[0], p, existing, UpdateInput{Name: &in.Name, Channels: in.Channels})
	return plan, err
}

func channelsWithRecipients(existing []*models.Channel, replace *RecipientReplacement) []ChannelInput {
	out := make([]ChannelInput, 0, len(existing))
	var same, others []models.ChannelRecord
	for _, c := range existing {
		r := c.Record()
		if r.Type == replace.Type {
			same = append(same, r)
		} else {
			others = append(others, r)
		}
	}
	for i, rows := range chunks(replace.Recipients, models.MaxRecipientsPerChannel) {
		name := upperFirst(string(replace.Type))
		in := ChannelInput{Type: replace.Type, Recipients: rows}
		if i < len(same) {
			in.ID = same[i].ID
			name = same[i].Name
		} else if i > 0 {
			name = numbered(name, i+1)
		}
		in.Name = &name
		out = append(out, in)
	}
	for _, r := range others {
		out = append(out, ChannelInput{ID: r.ID, Name: &r.Name, Type: r.Type, Enabled: &r.Enabled})
	}
	return out
}

func (s *Service) PrepareForNewResource(ctx context.Context, actor *auth.Identity, in CreateInput) (*PreparedAlert, error) {
	p, err := s.deps.Registry.Require(in.ResourceType)
	if err != nil {
		return nil, err
	}
	event, err := p.Event(in.EventType)
	if err != nil {
		return nil, err
	}
	condition, err := event.condition([]byte("null"))
	if err != nil {
		return nil, err
	}
	plan, _, err := s.planCreate(ctx, actor, p, event, ResourceScope{Scope: models.Scope{OrgID: actor.OrgID.String(), ProjectID: in.ProjectID}, ResourceID: in.ResourceID}, &in, condition)
	return plan, err
}
func (s *Service) PrepareDefault(ctx context.Context, scope ResourceScope, kind, eventKey, name string, recipients []models.Recipient) (*PreparedAlert, error) {
	p, err := s.deps.Registry.Require(kind)
	if err != nil {
		return nil, err
	}
	event, err := p.Event(eventKey)
	if err != nil {
		return nil, err
	}
	cipher, err := s.cipher(ctx, scope.Scope)
	if err != nil {
		return nil, err
	}
	ciphertext, err := cipher.Encrypt(Config{})
	if err != nil {
		return nil, err
	}
	creator := models.Creator{ActorType: "platform"}
	channel, err := models.NewChannel(&models.ChannelRecord{Scope: scope.Scope, Creator: creator, Name: "Email", Type: models.ChannelEmail, EncryptedConfig: ciphertext, Recipients: recipients}, nil)
	if err != nil {
		return nil, err
	}
	a, err := models.NewAlert(&models.AlertRecord{Scope: scope.Scope, Creator: creator, Name: name, ResourceType: kind, ResourceID: scope.ResourceID, EventType: eventKey,
		TriggerType: event.Trigger, ChannelIDs: []string{channel.ID()}}, nil)
	if err != nil {
		return nil, err
	}
	return &PreparedAlert{create: a, newChannels: []*models.Channel{channel}, limitedPerResource: present(scope.ResourceID) && p.SupportsMultipleAlertsPerEvent}, nil
}
func (s *Service) ApplyPrepared(ctx context.Context, tx *pgtx.Tx, prepared *PreparedAlert) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		_, err := prepared.Apply(ctx, st)
		return err
	})
}
func (s *Service) DeleteForResources(ctx context.Context, tx *pgtx.Tx, selector store.Selector) (int, error) {
	return s.deleteSelected(ctx, s.deps.Tx.Within(tx), selector, true)
}
func (s *Service) MoveToResource(ctx context.Context, tx *pgtx.Tx, kind, from, to string) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		return st.Alerts().MoveToResource(ctx, kind, from, to)
	})
}
func (s *Service) CopyToResource(ctx context.Context, tx *pgtx.Tx, kind, project, from, to string) error {
	return s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		alerts, err := st.Alerts().ListBySelector(ctx, store.Selector{ResourceType: kind, ResourceIDs: []string{from}, ProjectID: &project}, pgtx.Primary)
		if err != nil {
			return err
		}
		for _, a := range alerts {
			channels, err := st.Channels().ListByAlert(ctx, a.ID(), pgtx.Primary)
			if err != nil {
				return err
			}
			byID := map[string]*models.Channel{}
			for _, c := range channels {
				byID[c.ID()] = c
			}
			var copies []*models.Channel
			var ids []string
			for _, id := range a.ChannelIDs() {
				if c := byID[id]; c != nil {
					copy := c.Copy()
					copies = append(copies, copy)
					ids = append(ids, copy.ID())
				}
			}
			clone, err := a.CopyTo(to, ids)
			if err != nil {
				return err
			}
			if _, err := st.Alerts().Create(ctx, clone); err != nil {
				return err
			}
			plan := PreparedAlert{newChannels: copies}
			if err := plan.insertChannels(ctx, st, clone.ID()); err != nil {
				return err
			}
		}
		return nil
	})
}
func (s *Service) ListResourceIDs(ctx context.Context, kind string, cursor *string, limit int) ([]string, error) {
	return s.deps.Stores.Alerts().ListResourceIDs(ctx, kind, cursor, limit, pgtx.Replica)
}
func (s *Service) ListRecipientsForResources(ctx context.Context, in store.ResourceRecipients) ([]store.ResourceRecipient, error) {
	return s.deps.Stores.Alerts().ListRecipientsForResources(ctx, in, pgtx.Replica)
}

// ListForResourceTypeForUpdate locks a project's alerts of kind in id order for the rest of tx, so the caller can
// decide from each condition which to delete.
func (s *Service) ListForResourceTypeForUpdate(ctx context.Context, tx *pgtx.Tx, kind, project string) ([]*models.Alert, error) {
	var alerts []*models.Alert
	err := s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		var err error
		alerts, err = st.Alerts().ListByResourceTypeForUpdate(ctx, kind, project)
		return err
	})
	return alerts, err
}
