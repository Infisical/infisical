package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/clients"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Spec: backend/src/domains/platform/audit-log-storage/ee/services/stream-delivery/service.ts.

const (
	// FlushWorkerConcurrency is how many flush jobs one pod runs at once.
	FlushWorkerConcurrency = 5
	// The sweeper runs well inside the stale claim threshold, so a stuck worker is recovered within
	// about fifteen minutes.
	StaleClaimSweepInterval = 5 * time.Minute
	CleanupInterval         = 15 * time.Minute

	deliveryBatchSize = 500
	// So one wedged stream cannot hold a worker: rows left over are picked up by the next flush.
	maxBatchesPerJob = 10
	// Single mode sends one request per row. They go out in waves of this size, bounded so a legacy
	// webhook receiver does not get a full claim of connections at once.
	singleModeSendConcurrency = 5

	// A flush job's worst-case legitimate hold is maxBatchesPerJob times the provider's batch
	// timeout, about five minutes, so a claim older than this cannot belong to a live worker.
	staleClaimThreshold  = 10 * time.Minute
	staleSweepBatchSize  = 1000
	staleSweepMaxBatches = 10

	// Delivered rows are the dedup guard against the same logs fanned out again from an ingestion
	// batch that was not trimmed, so they only need to outlive that window.
	deliveredRetention = 15 * time.Minute
	pruneBatchSize     = 10_000
	pruneMaxBatches    = 100

	// The event outbox refuses large payloads, and delivery errors are short network messages, so
	// this only guards a pathological one from failing the emit.
	maxDeliveryErrorLength = 500

	credentialsDecryptMessage = "Could not decrypt this stream's credentials. Check that the organization's KMS key is available, then update the stream's credentials."
)

// Sender delivers events to one provider.
type Sender interface {
	BatchLimit() clients.BatchLimit
	SendBatch(ctx context.Context, credentials json.RawMessage, events []clients.Event) error
}

// SingleSender is a Sender that also serves legacy single-mode streams.
type SingleSender interface {
	SendOne(ctx context.Context, credentials json.RawMessage, event clients.Event) error
}

// ActivityEvents decides what a stream receives of product session activity (PAM).
type ActivityEvents interface {
	IsActivityEvent(payload json.RawMessage) bool
	// PrepareForDelivery returns what to send, or false to withhold the event.
	PrepareForDelivery(payload json.RawMessage, option *models.SessionActivityOption) (json.RawMessage, bool)
}

// DeliveryFailed is the alert for a stream that started dropping events.
type DeliveryFailed struct {
	OrgID    uuid.UUID
	StreamID uuid.UUID
	// Provider is empty when the stream was already deleted.
	Provider     string
	ErrorMessage string
	DroppedCount int
	FailingSince time.Time
}

// FailureAlerts emits the delivery-failed event in the transaction that dropped the events.
type FailureAlerts interface {
	EmitDeliveryFailed(ctx context.Context, tx *pgtx.Tx, alert *DeliveryFailed) error
}

// DeliveryStores are the stores one delivery transaction writes.
type DeliveryStores struct {
	Streams store.Store
	Outbox  store.DeliveryStore
}

type DeliveryDeps struct {
	Streams  store.Store
	Outbox   store.DeliveryStore
	Tx       pgtx.Runner[DeliveryStores]
	Senders  map[models.Provider]Sender
	Cipher   Cipher
	Activity ActivityEvents
	Alerts   FailureAlerts
	Flush    *FlushQueue
}

// Delivery sends queued events to their streams and keeps the outbox tidy.
type Delivery struct {
	logger *slog.Logger
	deps   *DeliveryDeps
}

func NewDelivery(logger *slog.Logger, deps *DeliveryDeps) *Delivery {
	return &Delivery{logger: logger.With(slog.String("service", "audit-log-stream-outbox")), deps: deps}
}

type streamCredentials struct {
	from        []byte
	credentials json.RawMessage
	err         error
}

// RunFlushJob is the flush worker: it claims the stream's due deliveries, sends them and records
// the outcome, in bounded batches. It returns an error when the drain crashes, so the queue records
// the failed job.
func (d *Delivery) RunFlushJob(ctx context.Context, job FlushJob) error {
	sender, known := d.deps.Senders[models.Provider(job.Provider)]
	if !known {
		d.logger.ErrorContext(ctx, "unknown provider", slog.String("provider", job.Provider), slog.String("streamId", job.StreamID.String()))
		return nil
	}
	var credentials *streamCredentials
	for range maxBatchesPerJob {
		// From the primary for every batch, so delivery uses the destination and session activity
		// settings saved together.
		stream, err := d.deps.Streams.FindByID(ctx, job.StreamID, pgtx.Primary)
		if err != nil {
			return d.crashed(ctx, job, err)
		}
		if stream == nil {
			d.logger.WarnContext(ctx, "stream deleted, dropping flush", slog.String("streamId", job.StreamID.String()))
			return nil
		}
		credentials = d.decryptOnce(ctx, stream, credentials, job)

		var claimed []*models.Delivery
		err = d.deps.Tx.Run(ctx, func(ctx context.Context, st DeliveryStores, _ *pgtx.Tx) (err error) {
			claimed, err = st.Outbox.ClaimBatch(ctx, job.StreamID, deliveryBatchSize)
			return err
		})
		if err != nil {
			return d.crashed(ctx, job, err)
		}
		if len(claimed) == 0 {
			return nil
		}
		// Stop at the first claim with a failure rather than pile load on a degraded endpoint:
		// backoff on the retried rows decides when they come back.
		anyFailed, err := d.deliverClaim(ctx, job, stream, sender, credentials, claimed)
		if err != nil {
			return d.crashed(ctx, job, err)
		}
		if anyFailed {
			return nil
		}
	}
	return nil
}

func (d *Delivery) crashed(ctx context.Context, job FlushJob, err error) error {
	d.logger.ErrorContext(ctx, "flush worker crashed", slog.Any("error", err),
		slog.String("provider", job.Provider), slog.String("streamId", job.StreamID.String()), slog.String("orgId", job.OrgID.String()))
	return err
}

// A decrypt failure goes down the same retry, drop and alert path as a failing endpoint. Returning
// it instead would leave the rows unclaimed, so they would never use up their attempts and nobody
// would be told.
func (d *Delivery) decryptOnce(ctx context.Context, stream *models.Stream, previous *streamCredentials, job FlushJob) *streamCredentials {
	if previous != nil && bytes.Equal(previous.from, stream.EncryptedCredentials()) {
		return previous
	}
	credentials, err := d.deps.Cipher.Decrypt(ctx, stream.OrgID(), stream.EncryptedCredentials())
	if err != nil {
		// The message reaches the alert and the stream's lastDeliveryError, so the KMS detail stays in the log.
		d.logger.ErrorContext(ctx, "failed to decrypt stream credentials", slog.Any("error", err),
			slog.String("provider", job.Provider), slog.String("streamId", job.StreamID.String()), slog.String("orgId", job.OrgID.String()))
		return &streamCredentials{from: stream.EncryptedCredentials(), err: errors.New(credentialsDecryptMessage)}
	}
	return &streamCredentials{from: stream.EncryptedCredentials(), credentials: credentials}
}

// deliverClaim answers whether any chunk failed.
func (d *Delivery) deliverClaim(
	ctx context.Context, job FlushJob, stream *models.Stream, sender Sender, credentials *streamCredentials, claimed []*models.Delivery,
) (bool, error) {
	isSingleMode := stream.Mode() == models.ModeSingle

	// The stream's current option applies, since once session activity is turned off anyone with
	// stream access can repoint the stream. A withheld event counts as delivered.
	deliverable := make([]*models.Delivery, 0, len(claimed))
	for _, delivery := range claimed {
		if !d.deps.Activity.IsActivityEvent(delivery.Payload()) {
			deliverable = append(deliverable, delivery)
			continue
		}
		prepared, send := d.deps.Activity.PrepareForDelivery(delivery.Payload(), stream.Filters().SessionActivity())
		if !send {
			delivery.MarkDelivered()
			continue
		}
		delivery.DeliverAs(prepared)
		deliverable = append(deliverable, delivery)
	}

	var chunks [][]*models.Delivery
	waveSize := 1
	if isSingleMode {
		waveSize = singleModeSendConcurrency
		for _, delivery := range deliverable {
			chunks = append(chunks, []*models.Delivery{delivery})
		}
	} else {
		chunks = models.ChunkByBatchLimit(deliverable, models.BatchLimit(sender.BatchLimit()))
	}
	for start := 0; start < len(chunks); start += waveSize {
		wave := chunks[start:min(start+waveSize, len(chunks))]
		errs := make([]error, len(wave))
		var wg sync.WaitGroup
		for i, chunk := range wave {
			wg.Go(func() { errs[i] = sendChunk(ctx, sender, job.Provider, credentials, isSingleMode, chunk) })
		}
		wg.Wait()
		for i, chunk := range wave {
			if errs[i] == nil {
				for _, delivery := range chunk {
					delivery.MarkDelivered()
				}
				continue
			}
			d.logger.WarnContext(ctx, "batch delivery failed", slog.String("error", errs[i].Error()), slog.Int("chunkSize", len(chunk)),
				slog.String("provider", job.Provider), slog.String("streamId", job.StreamID.String()), slog.String("orgId", job.OrgID.String()))
			for _, delivery := range chunk {
				delivery.RecordFailedAttempt(errs[i].Error())
			}
		}
	}

	sent := 0
	for _, delivery := range deliverable {
		if delivery.Outcome() == models.OutcomeDelivered {
			sent++
		}
	}
	failed := len(deliverable) - sent
	var dropped []*models.Delivery
	for _, delivery := range claimed {
		if delivery.Outcome() == models.OutcomeDropped {
			dropped = append(dropped, delivery)
		}
	}

	err := d.deps.Tx.Run(ctx, func(ctx context.Context, st DeliveryStores, tx *pgtx.Tx) error {
		if err := st.Outbox.SaveOutcomes(ctx, claimed); err != nil {
			return err
		}
		if len(dropped) > 0 {
			return d.flagFailing(ctx, st, tx, job.StreamID, job.OrgID, job.Provider, dropped)
		}
		if failed == 0 && sent > 0 {
			// On every clean batch rather than only when the stream was read as failing, so a
			// missed clear cannot silence the next outage.
			return st.Streams.ClearFailing(ctx, job.StreamID)
		}
		return nil
	})
	if err != nil {
		return false, err
	}
	if len(dropped) > 0 {
		// There is no dead letter queue, so this log is all that is left of a dropped event.
		d.logger.ErrorContext(ctx, "dropping events after exhausting retries", slog.Int("count", len(dropped)),
			slog.Int("maxAttempts", models.MaxDeliveryAttempts), slog.String("error", dropped[0].LastError()),
			slog.String("provider", job.Provider), slog.String("streamId", job.StreamID.String()), slog.String("orgId", job.OrgID.String()))
	}
	return failed > 0, nil
}

func sendChunk(ctx context.Context, sender Sender, provider string, credentials *streamCredentials, isSingleMode bool, chunk []*models.Delivery) error {
	if credentials.err != nil {
		return credentials.err
	}
	events := make([]clients.Event, 0, len(chunk))
	for _, delivery := range chunk {
		var event clients.Event
		if err := json.Unmarshal(delivery.OutgoingPayload(), &event); err != nil {
			return fmt.Errorf("unreadable event payload: %w", err)
		}
		events = append(events, event)
	}
	if !isSingleMode {
		return sender.SendBatch(ctx, credentials.credentials, events)
	}
	single, supported := sender.(SingleSender)
	if !supported {
		return fmt.Errorf("provider '%s' does not support single stream mode", provider)
	}
	return single.SendOne(ctx, credentials.credentials, events[0])
}

// SweepStaleClaims hands back claims whose worker died, drops those out of attempts, and wakes
// streams with overdue deliveries.
func (d *Delivery) SweepStaleClaims(ctx context.Context) error {
	retried, dropped := 0, 0
	// Each batch is its own transaction, so a backlog left by a worker outage never holds more than
	// one batch of row locks. Whatever is left past the cap waits for the next sweep.
	for range staleSweepMaxBatches {
		claimed, batchDropped, err := d.recoverStaleClaimBatch(ctx)
		if err != nil {
			return err
		}
		retried += claimed - batchDropped
		dropped += batchDropped
		if claimed < staleSweepBatchSize {
			break
		}
	}
	if retried > 0 || dropped > 0 {
		d.logger.WarnContext(ctx, "recovered stale claims", slog.Int("retried", retried), slog.Int("dropped", dropped),
			slog.Duration("threshold", staleClaimThreshold))
	}

	// A drain that stopped on a failure leaves rows nobody wakes once their backoff ends, unless
	// another event arrives for the stream. The debounce and the claim's SKIP LOCKED keep this
	// from delivering twice.
	overdue, err := d.deps.Outbox.ListStreamsWithOverdueDeliveries(ctx, pgtx.Primary)
	if err != nil {
		return err
	}
	woken := 0
	for _, ref := range overdue {
		if d.deps.Flush.Wake(ctx, FlushJob(ref)) {
			woken++
		}
	}
	if len(overdue) > 0 {
		d.logger.InfoContext(ctx, "swept overdue streams", slog.Int("overdue", len(overdue)), slog.Int("woken", woken))
	}
	return nil
}

func (d *Delivery) recoverStaleClaimBatch(ctx context.Context) (claimed, dropped int, err error) {
	err = d.deps.Tx.Run(ctx, func(ctx context.Context, st DeliveryStores, tx *pgtx.Tx) error {
		stale, err := st.Outbox.LockStaleClaims(ctx, staleClaimThreshold, staleSweepBatchSize)
		if err != nil {
			return err
		}
		for _, delivery := range stale {
			delivery.ExpireClaim()
		}
		if err := st.Outbox.SaveOutcomes(ctx, stale); err != nil {
			return err
		}
		droppedByStream := map[uuid.UUID][]*models.Delivery{}
		var streamIDs []uuid.UUID
		for _, delivery := range stale {
			if delivery.Outcome() != models.OutcomeDropped {
				continue
			}
			if _, seen := droppedByStream[delivery.StreamID()]; !seen {
				streamIDs = append(streamIDs, delivery.StreamID())
			}
			droppedByStream[delivery.StreamID()] = append(droppedByStream[delivery.StreamID()], delivery)
			dropped++
		}
		for _, streamID := range streamIDs {
			// Absent for a stream already deleted, one of the reasons a claim goes stale; flagging it
			// then matches no row.
			stream, err := st.Streams.FindByID(ctx, streamID, pgtx.Primary)
			if err != nil {
				return err
			}
			provider := ""
			if stream != nil {
				provider = string(stream.Provider())
			}
			drops := droppedByStream[streamID]
			if err := d.flagFailing(ctx, st, tx, streamID, drops[0].OrgID(), provider, drops); err != nil {
				return err
			}
		}
		claimed = len(stale)
		return nil
	})
	return claimed, dropped, err
}

// In the drop's transaction, so the drop, the flag and the alert commit together. Only the healthy
// to failing edge emits, so a stream that stays down does not alert again on every drop.
func (d *Delivery) flagFailing(
	ctx context.Context, st DeliveryStores, tx *pgtx.Tx, streamID, orgID uuid.UUID, provider string, dropped []*models.Delivery,
) error {
	errorMessage := dropped[0].LastError()
	if runes := []rune(errorMessage); len(runes) > maxDeliveryErrorLength {
		errorMessage = string(runes[:maxDeliveryErrorLength])
	}
	failingSince, err := st.Streams.MarkFailing(ctx, streamID, errorMessage)
	if err != nil || failingSince == nil {
		return err
	}
	return d.deps.Alerts.EmitDeliveryFailed(ctx, tx, &DeliveryFailed{
		OrgID: orgID, StreamID: streamID, Provider: provider, ErrorMessage: errorMessage, DroppedCount: len(dropped), FailingSince: *failingSince,
	})
}

// RunCleanup prunes delivered rows past their retention and rows of deleted streams. A failure is
// logged, not returned: the next run retries.
func (d *Delivery) RunCleanup(ctx context.Context) {
	if err := d.prune(ctx); err != nil {
		d.logger.ErrorContext(ctx, "cleanup prune failed", slog.Any("error", err))
	}
}

func (d *Delivery) prune(ctx context.Context) error {
	deleted := 0
	for batch := range pruneMaxBatches {
		removed, err := d.deps.Outbox.DeleteDeliveredOlderThan(ctx, deliveredRetention, pruneBatchSize)
		if err != nil {
			return err
		}
		deleted += removed
		if removed < pruneBatchSize {
			break
		}
		if batch == pruneMaxBatches-1 {
			d.logger.WarnContext(ctx, "delivered-row prune hit the batch ceiling; eligible rows remain, cleanup is not keeping up",
				slog.Int("maxBatches", pruneMaxBatches), slog.Int("batchSize", pruneBatchSize), slog.Int("deleted", deleted))
		}
	}
	if deleted > 0 {
		d.logger.InfoContext(ctx, "pruned delivered rows", slog.Int("deleted", deleted), slog.Duration("retention", deliveredRetention))
	}

	// A deleted stream's rows have no drain or delivered-row prune left to remove them.
	orphaned := 0
	for range pruneMaxBatches {
		removed := 0
		err := d.deps.Tx.Run(ctx, func(ctx context.Context, st DeliveryStores, _ *pgtx.Tx) (err error) {
			removed, err = st.Outbox.DeleteOrphanedBatch(ctx, pruneBatchSize)
			return err
		})
		if err != nil {
			return err
		}
		orphaned += removed
		if removed < pruneBatchSize {
			break
		}
	}
	if orphaned > 0 {
		d.logger.InfoContext(ctx, "pruned rows of deleted streams", slog.Int("deleted", orphaned))
	}
	return nil
}
