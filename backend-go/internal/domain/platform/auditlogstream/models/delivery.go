package models

import (
	"encoding/json"
	"math/rand/v2"
	"time"

	"github.com/google/uuid"
)

// Spec: backend/src/domains/platform/audit-log-storage/ee/models/{stream-delivery,stream-delivery-limits}.ts.

const (
	// FlushDebounce is how long the first writer for a stream delays its flush; writers within the
	// window are covered by that job.
	FlushDebounce = 5 * time.Second
	// MaxDeliveryAttempts is after how many failures a delivery is dropped: there is no dead
	// letter queue.
	MaxDeliveryAttempts = 5

	backoffBase = 30 * time.Second
	// staleClaimError is shown to customers in the delivery-failed alert, where a stale claim has
	// no provider error to report.
	staleClaimError = "The delivery worker stopped during the final delivery attempt."
)

// DeliveryStatus is a delivery's stored status. Frozen: the outbox table's CHECK allows exactly
// these. A dropped delivery is deleted, not stored.
type DeliveryStatus string

const (
	DeliveryPending    DeliveryStatus = "pending"
	DeliveryProcessing DeliveryStatus = "processing"
	DeliveryRetry      DeliveryStatus = "retry"
	DeliveryDelivered  DeliveryStatus = "delivered"
)

// DueDeliveryStatuses are the statuses a claim picks up once nextRetryAt has passed.
var DueDeliveryStatuses = []DeliveryStatus{DeliveryPending, DeliveryRetry}

type DeliveryOutcome string

const (
	OutcomeDelivered DeliveryOutcome = "delivered"
	OutcomeRetry     DeliveryOutcome = "retry"
	OutcomeDropped   DeliveryOutcome = "dropped"
)

// BatchLimit caps one request to a destination.
type BatchLimit struct {
	MaxLogs  int
	MaxBytes int
}

// DeliveryRecord is a delivery as stored. Payload is the event's JSON.
type DeliveryRecord struct {
	ID       int64
	StreamID uuid.UUID
	OrgID    uuid.UUID
	Payload  json.RawMessage
	Attempts int
}

// Delivery is one event queued for one stream. There is no constructor for a new one: the store
// inserts rows and a claim restores them.
type Delivery struct {
	record           DeliveryRecord
	outgoing         json.RawMessage
	outcome          DeliveryOutcome
	retryImmediately bool
	lastError        string
}

func RestoreDelivery(rec *DeliveryRecord) *Delivery { return &Delivery{record: *rec} }

func (d *Delivery) ID() int64                { return d.record.ID }
func (d *Delivery) StreamID() uuid.UUID      { return d.record.StreamID }
func (d *Delivery) OrgID() uuid.UUID         { return d.record.OrgID }
func (d *Delivery) Payload() json.RawMessage { return d.record.Payload }
func (d *Delivery) Attempts() int            { return d.record.Attempts }

// Outcome is empty until the delivery was attempted.
func (d *Delivery) Outcome() DeliveryOutcome { return d.outcome }

// LastError is empty unless the last attempt failed.
func (d *Delivery) LastError() string { return d.lastError }

// OutgoingPayload is what is sent: the stored payload, unless the stream's current options changed
// it for delivery.
func (d *Delivery) OutgoingPayload() json.RawMessage {
	if d.outgoing != nil {
		return d.outgoing
	}
	return d.record.Payload
}

func (d *Delivery) DeliverAs(payload json.RawMessage) { d.outgoing = payload }

func (d *Delivery) MarkDelivered() {
	d.outcome, d.lastError = OutcomeDelivered, ""
}

func (d *Delivery) RecordFailedAttempt(message string) { d.fail(message, false) }

// ExpireClaim is for a worker that never reported back. That counts as an attempt, so an event
// that crashes the worker cannot loop forever, and the retry is due at once since no destination
// refused it.
func (d *Delivery) ExpireClaim() { d.fail(staleClaimError, true) }

func (d *Delivery) fail(message string, retryImmediately bool) {
	d.record.Attempts++
	d.lastError, d.retryImmediately = message, retryImmediately
	d.outcome = OutcomeRetry
	if d.record.Attempts >= MaxDeliveryAttempts {
		d.outcome = OutcomeDropped
	}
}

// DrawRetryDelay is how long to wait before the next attempt; ok is false unless the delivery is
// waiting on a retry. Exponential with jitter, so every call gives a different delay; the exponent
// is clamped so raising the attempt cap cannot make it run away.
func (d *Delivery) DrawRetryDelay() (delay time.Duration, ok bool) {
	if d.outcome != OutcomeRetry {
		return 0, false
	}
	if d.retryImmediately {
		return 0, true
	}
	base := backoffBase << min(d.record.Attempts-1, 10)
	return base + rand.N(min(base/2, 30*time.Second)), true //nolint:gosec // jitter, not a secret
}

// Record is the stored form.
func (d *Delivery) Record() *DeliveryRecord {
	rec := d.record
	return &rec
}

// ChunkByBatchLimit splits deliveries into requests within the provider's limits, filling each
// before opening the next. A payload over the byte cap goes alone, since it cannot be split.
func ChunkByBatchLimit(deliveries []*Delivery, limit BatchLimit) [][]*Delivery {
	var chunks [][]*Delivery
	var current []*Delivery
	currentBytes := 0
	for _, delivery := range deliveries {
		size := len(delivery.OutgoingPayload())
		switch {
		case size > limit.MaxBytes:
			if len(current) > 0 {
				chunks = append(chunks, current)
			}
			chunks = append(chunks, []*Delivery{delivery})
			current, currentBytes = nil, 0
		case len(current) >= limit.MaxLogs || currentBytes+size > limit.MaxBytes:
			chunks = append(chunks, current)
			current, currentBytes = []*Delivery{delivery}, size //nolint:prealloc // a chunk has no useful capacity hint
		default:
			current = append(current, delivery)
			currentBytes += size
		}
	}
	if len(current) > 0 {
		chunks = append(chunks, current)
	}
	return chunks
}
