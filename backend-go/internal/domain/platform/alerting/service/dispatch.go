package service

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type DispatchOutcome string

const (
	AlertMissing    DispatchOutcome = "alert-not-found"
	AlertDisabled   DispatchOutcome = "alert-disabled"
	NoProvider      DispatchOutcome = "no-provider"
	NoChannels      DispatchOutcome = "no-channels"
	NoTargets       DispatchOutcome = "no-due-targets"
	NoRecipients    DispatchOutcome = "no-recipients"
	AllDeduped      DispatchOutcome = "all-deduped"
	DeliveryFailed  DispatchOutcome = "delivery-failed"
	DeliveryPartial DispatchOutcome = "delivery-partial"
	DeliverySuccess DispatchOutcome = "delivery-success"
)

type DispatchQueue interface {
	Enqueue(context.Context, string, time.Time) error
}
type ResolutionRetry interface {
	EnqueueResolution(context.Context, models.Scope, string, []string) error
}
type DeliveryFailure struct {
	ChannelID, ChannelName, Error string
	ChannelType                   models.ChannelType
	TargetIDs, RejectedRecipients []string
}
type TargetCap interface{ MaxTargetsPerRun() int }
type Dispatch struct {
	alerts     *Service
	queue      DispatchQueue
	resolution *Resolution
	retry      ResolutionRetry
}
type DispatchDeps struct {
	Alerts     *Service
	Queue      DispatchQueue
	Resolution *Resolution
	Retry      ResolutionRetry
}

func NewDispatch(in DispatchDeps) *Dispatch {
	return &Dispatch{alerts: in.Alerts, queue: in.Queue, resolution: in.Resolution, retry: in.Retry}
}
func (d *Dispatch) RunDaily(ctx context.Context) error {
	s := d.alerts
	if d.queue == nil {
		return errutil.NotImplemented("Alert dispatch queue is not available")
	}
	now := s.deps.Now()
	for _, kind := range s.deps.Registry.ResourceTypes() {
		rows, err := s.deps.Stores.Alerts().ListEnabledScheduled(ctx, kind, pgtx.Replica)
		if err != nil {
			return err
		}
		rows, err = s.filterLive(ctx, rows, pgtx.Replica)
		if err != nil {
			return err
		}
		for _, a := range rows {
			if err := d.queue.Enqueue(ctx, a.ID(), now); err != nil {
				return err
			}
		}
	}
	cutoff := now.AddDate(0, 0, -models.HistoryRetentionDays)
	for range 20 {
		n, err := s.deps.Stores.History().DeleteBatchOlderThan(ctx, cutoff, 5000)
		if err != nil {
			return err
		}
		if n < 5000 {
			break
		}
	}
	_, err := s.deps.Stores.SlackMessages().DeleteCreatedBefore(ctx, cutoff)
	return err
}
func (d *Dispatch) RunJob(ctx context.Context, id string, asOf time.Time) (DispatchOutcome, error) {
	s := d.alerts
	a, err := s.deps.Stores.Alerts().Find(ctx, id, pgtx.Primary)
	if err != nil {
		return "", err
	}
	if a == nil {
		return AlertMissing, nil
	}
	r := a.Record()
	live, err := s.projectLive(ctx, r.ProjectID, pgtx.Primary)
	if err != nil {
		return "", err
	}
	if !live {
		return AlertMissing, nil
	}
	if !r.Enabled {
		return AlertDisabled, nil
	}
	if asOf.IsZero() {
		asOf = s.deps.Now()
	}
	return d.run(ctx, a, TargetQuery{AsOf: asOf})
}
func (d *Dispatch) ListForEvent(ctx context.Context, scope store.EventScope) ([]*models.Alert, error) {
	s := d.alerts
	alerts, err := s.deps.Stores.Alerts().ListEnabledForEvent(ctx, scope, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	return s.filterLive(ctx, alerts, pgtx.Primary)
}
func (d *Dispatch) RunEvent(ctx context.Context, a *models.Alert, q TargetQuery) (DispatchOutcome, error) {
	outcome, err := d.run(ctx, a, q)
	if err != nil || d.resolution == nil {
		return outcome, err
	}
	r := a.Record()
	p := d.alerts.deps.Registry.Get(r.ResourceType)
	if p == nil || p.MessageResolver == nil || !slices.Contains(p.MessageResolver.OpeningEvents, r.EventType) {
		return outcome, nil
	}
	failures, resolveErr := d.resolution.Resolve(ctx, r.Scope, r.ResourceType, q.TargetIDs)
	if resolveErr != nil || len(failures) > 0 {
		d.alerts.logger.WarnContext(ctx, "Failed to update closed alert messages", "alertId", a.ID(), "failures", failures, "error", resolveErr)
		if d.retry != nil {
			if err := d.retry.EnqueueResolution(ctx, r.Scope, r.ResourceType, q.TargetIDs); err != nil {
				d.alerts.logger.ErrorContext(ctx, "Failed to enqueue alert message update", "alertId", a.ID(), "error", err)
			}
		}
	}
	return outcome, nil
}
func (d *Dispatch) run(ctx context.Context, a *models.Alert, q TargetQuery) (DispatchOutcome, error) {
	s := d.alerts
	q.Alert = a.Record()
	r := q.Alert
	p := s.deps.Registry.Get(r.ResourceType)
	if p == nil {
		return NoProvider, nil
	}
	find := p.FindScheduledTargets
	var eventID *string
	if q.EventID != "" {
		find = p.FindEventTargets
		eventID = &q.EventID
	}
	if find == nil {
		return NoProvider, nil
	}
	channels, err := s.deps.Stores.Channels().ListByAlert(ctx, r.ID, pgtx.Primary)
	if err != nil {
		return "", err
	}
	var sent []string
	if eventID != nil {
		sent, err = s.deps.Stores.History().ListDeliveredChannelIDsForEvent(ctx, r.ID, q.EventID, pgtx.Primary)
		if err != nil {
			return "", err
		}
	}
	active := make([]models.ChannelRecord, 0, len(channels))
	for _, ch := range channels {
		record := ch.Record()
		if record.Enabled && !slices.Contains(sent, record.ID) && (eventID == nil || !record.CreatedAt.After(q.OccurredAt)) {
			active = append(active, record)
		}
	}
	if len(active) == 0 {
		return NoChannels, nil
	}
	var recent []store.TargetDelivery
	if eventID == nil {
		window := 24 * time.Hour
		if p.DedupWindow != nil {
			window = p.DedupWindow(r.Condition)
		}
		q.Since = s.deps.Now().Add(-window - 15*time.Minute)
		for _, ch := range active {
			q.ChannelIDs = append(q.ChannelIDs, ch.ID)
		}
	}
	targets, err := find(ctx, q)
	if err != nil {
		return "", err
	}
	if len(targets) == 0 {
		return NoTargets, nil
	}
	if eventID == nil {
		ids := make([]string, 0, len(targets))
		for _, target := range targets {
			ids = append(ids, target.ID)
		}
		recent, err = s.deps.Stores.History().ListRecentlyAlertedTargets(ctx, r.ID, ids, q.Since, pgtx.Primary)
		if err != nil {
			return "", err
		}
	}
	type work struct {
		channel models.ChannelRecord
		targets []Target
	}
	jobs := []work{}
	byChannel := map[string][]models.Recipient{}
	for _, ch := range active {
		var due []Target
		for _, target := range targets {
			if !slices.Contains(recent, store.TargetDelivery{ChannelID: ch.ID, TargetID: target.ID}) {
				due = append(due, target)
			}
		}
		if capper, ok := s.deps.Senders[ch.Type].(TargetCap); ok && capper.MaxTargetsPerRun() > 0 {
			due = due[:min(len(due), capper.MaxTargetsPerRun())]
		}
		if len(due) == 0 {
			continue
		}
		jobs = append(jobs, work{ch, due})
		if ch.Type.Directed() {
			byChannel[ch.ID] = ch.Recipients
		}
	}
	if len(jobs) == 0 {
		return AllDeduped, nil
	}
	if p.BuildPayload == nil {
		return "", errutil.NotImplemented("Alert payload builder is not available for '%s'", p.ResourceType)
	}
	cipher, err := s.cipher(ctx, r.Scope)
	if err != nil {
		return "", err
	}
	recipients, err := s.ResolveRecipients(ctx, recipientScope(r.Scope, p.RecipientPolicy), byChannel, q.Approvers)
	if err != nil {
		return "", err
	}
	var deliveries []models.Delivery
	var failures []DeliveryFailure
	good, bad := 0, 0
	hasError := false
	for _, job := range jobs {
		ch := job.channel
		if ch.Type.Directed() && len(recipients[ch.ID]) == 0 {
			continue
		}
		payload, err := p.BuildPayload(ctx, r, job.targets)
		if err != nil {
			return "", err
		}
		if p.SendsAlertDescription && r.Description != nil {
			payload.Alert.Description = *r.Description
		}
		if len(payload.Items) == 1 && p.MessageResolver != nil && slices.Contains(p.MessageResolver.OpeningEvents, r.EventType) {
			payload.ResolvableTargetID = payload.Items[0].ID
		}
		result := d.deliver(ctx, cipher, ch, SendInput{ChannelID: ch.ID, AlertID: &r.ID, Scope: ch.Scope, Payload: payload, Recipients: recipients[ch.ID]})
		hasError = hasError || result.Error != ""
		if result.Success {
			good++
		} else {
			bad++
		}
		failure := DeliveryFailure{ChannelID: ch.ID, ChannelName: ch.Name, ChannelType: ch.Type, Error: result.Error, RejectedRecipients: result.RejectedRecipients}
		perTarget := map[string]bool{}
		for _, target := range result.TargetResults {
			perTarget[target.ID] = target.Success
		}
		for _, target := range job.targets {
			success, ok := perTarget[target.ID]
			if !ok {
				success = result.Success
			}
			status := models.RunSuccess
			if !success {
				status = models.RunFailed
				failure.TargetIDs = append(failure.TargetIDs, target.ID)
			}
			deliveries = append(deliveries, models.Delivery{TargetID: target.ID, ChannelID: &ch.ID, ChannelType: ch.Type, Status: status})
		}
		if ch.Type == models.ChannelEmail && (result.Error != "" || len(failure.TargetIDs) > 0 || len(failure.RejectedRecipients) > 0) {
			plain := map[string]bool{}
			for _, recipient := range recipients[ch.ID] {
				if recipient.UserID == "" {
					plain[strings.ToLower(recipient.Email)] = true
				}
			}
			failure.RejectedRecipients = slices.DeleteFunc(failure.RejectedRecipients, func(email string) bool {
				return !plain[strings.ToLower(email)]
			})
			failures = append(failures, failure)
		}
	}
	if good+bad == 0 {
		return NoRecipients, nil
	}
	status, outcome := models.RunSuccess, DeliverySuccess
	if good == 0 {
		status, outcome = models.RunFailed, DeliveryFailed
	} else if bad > 0 {
		status, outcome = models.RunPartial, DeliveryPartial
	} else if hasError {
		status = models.RunPartial
	}
	d.recordHistory(ctx, models.NewHistoryEntry(r.ID, eventID, status, deliveries))
	if len(failures) > 0 && p.RecordDeliveryFailures != nil {
		if err := p.RecordDeliveryFailures(ctx, r, failures); err != nil {
			s.logger.ErrorContext(ctx, "Failed to record alert delivery failures", "alertId", r.ID, "error", err)
		}
	}
	return outcome, nil
}
func (d *Dispatch) deliver(ctx context.Context, cipher Cipher, ch models.ChannelRecord, in SendInput) SendResult {
	sender := d.alerts.deps.Senders[ch.Type]
	if sender == nil {
		return SendResult{Error: "Unknown channel type"}
	}
	config, err := cipher.Decrypt(ch.EncryptedConfig)
	if err != nil {
		return SendResult{Error: "Failed to decrypt channel config"}
	}
	in.Config = config
	if !ch.Type.Directed() {
		out, err := sender.Send(ctx, in)
		if err != nil {
			out.Success = false
			out.Error = deliveryError(out, err)
		}
		return out
	}
	if len(in.Recipients) == 0 {
		return SendResult{Error: "No recipients could be resolved in this scope"}
	}
	result := SendResult{}
	for _, batch := range recipientBatches(config, in.Recipients) {
		args := in
		args.Recipients = batch
		out, err := sender.Send(ctx, args)
		if err == nil && out.Success {
			result.Success = result.Success || len(out.RejectedRecipients) < len(batch)
			result.RejectedRecipients = append(result.RejectedRecipients, out.RejectedRecipients...)
		} else {
			for _, r := range batch {
				result.RejectedRecipients = append(result.RejectedRecipients, r.Email)
			}
		}
		if result.Error == "" {
			result.Error = deliveryError(out, err)
		}
	}
	return result
}
func (d *Dispatch) recordHistory(ctx context.Context, entry *models.HistoryEntry) {
	s := d.alerts
	for attempt := 1; attempt <= 3; attempt++ {
		err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error { return st.History().Create(ctx, entry) })
		if err == nil {
			return
		}
		if attempt == 3 {
			s.logger.ErrorContext(ctx, "Failed to record alert history", "alertId", entry.Record().AlertID, "error", err)
			return
		}
		timer := time.NewTimer(time.Duration(attempt) * 250 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
