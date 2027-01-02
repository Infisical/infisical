package models

import (
	"encoding/json"
	"math/rand/v2"
	"time"

	"github.com/google/uuid"
)

// Status is where an entry is in its delivery.
type Status string

const (
	StatusPending    Status = "pending"
	StatusProcessing Status = "processing"
	StatusRetry      Status = "retry"
	StatusDelivered  Status = "delivered"
	StatusFailed     Status = "failed"
)

// ResultStatus is what a consumer reports for one event.
type ResultStatus string

const (
	ResultDelivered ResultStatus = "delivered"
	ResultRetry     ResultStatus = "retry"
	ResultFailed    ResultStatus = "failed"
)

// Result is a consumer's verdict on one event. EventID is the event's ID, not the entry's.
type Result struct {
	EventID uuid.UUID
	Status  ResultStatus
	Error   string
}

const (
	// MaxAttempts puts the last attempt about an hour after the first.
	MaxAttempts = 8
	// BackoffBase is the wait before the first retry; it doubles per attempt.
	BackoffBase = 30 * time.Second

	noResultError   = "Consumer returned no result for this event"
	staleClaimError = "Worker did not report a result before the claim went stale"
)

// EntryRecord is an entry as stored.
type EntryRecord struct {
	ID         int64
	Consumer   string
	EventID    uuid.UUID
	EventType  string
	Payload    json.RawMessage
	OccurredAt time.Time
	Status     Status
	Attempts   int
	LastError  *string
}

// Entry is one consumer's delivery of one event. There is no constructor: the
// store inserts entries from events and a claim restores them.
type Entry struct {
	rec EntryRecord
}

// RestoreEntry rebuilds an entry from stored data. Only stores call it.
func RestoreEntry(rec EntryRecord) *Entry { return &Entry{rec: rec} }

// Record returns the entry as stores read it.
func (e *Entry) Record() EntryRecord { return e.rec }

func (e *Entry) ID() int64                { return e.rec.ID }
func (e *Entry) Consumer() string         { return e.rec.Consumer }
func (e *Entry) EventID() uuid.UUID       { return e.rec.EventID }
func (e *Entry) EventType() string        { return e.rec.EventType }
func (e *Entry) Payload() json.RawMessage { return e.rec.Payload }
func (e *Entry) OccurredAt() time.Time    { return e.rec.OccurredAt }
func (e *Entry) Status() Status           { return e.rec.Status }
func (e *Entry) Attempts() int            { return e.rec.Attempts }

// LastError is the error of the latest failed attempt, empty when there is none.
func (e *Entry) LastError() string {
	if e.rec.LastError == nil {
		return ""
	}
	return *e.rec.LastError
}

// IsFinalAttempt reports whether the entry fails after this attempt whatever the consumer returns.
func (e *Entry) IsFinalAttempt() bool { return e.rec.Attempts+1 >= MaxAttempts }

// Settle applies a consumer's result. A nil result means the consumer
// reported nothing for the event, which retries it rather than delivering it.
func (e *Entry) Settle(result *Result) {
	outcome := Result{Status: ResultRetry, Error: noResultError}
	if result != nil {
		outcome = *result
	}
	switch outcome.Status {
	case ResultDelivered:
		e.rec.Status = StatusDelivered
		e.rec.LastError = nil
	case ResultFailed:
		e.recordFailedAttempt(true, outcome.Error)
	case ResultRetry:
		e.recordFailedAttempt(false, outcome.Error)
	default:
		e.recordFailedAttempt(false, outcome.Error)
	}
}

// ExpireClaim counts an attempt whose worker never reported back.
func (e *Entry) ExpireClaim() { e.recordFailedAttempt(false, staleClaimError) }

func (e *Entry) recordFailedAttempt(terminal bool, cause string) {
	giveUp := terminal || e.IsFinalAttempt()
	e.rec.Attempts++
	e.rec.LastError = nil
	if cause != "" {
		e.rec.LastError = &cause
	}
	e.rec.Status = StatusRetry
	if giveUp {
		e.rec.Status = StatusFailed
	}
}

// DrawRetryDelay is how long to wait before the next attempt; ok is false
// unless the entry is waiting on a retry. Exponential with jitter, so every
// call draws a different delay.
func (e *Entry) DrawRetryDelay() (delay time.Duration, ok bool) {
	if e.rec.Status != StatusRetry {
		return 0, false
	}
	base := BackoffBase << min(max(e.rec.Attempts-1, 0), 10)
	jitter := rand.N(min(base/2, 30*time.Second))
	return base + jitter, true
}

// Claim is the entries one worker holds, in write order. The token fences it
// from a later claim on the same entries.
type Claim struct {
	lockToken uuid.UUID
	entries   []*Entry
}

// RestoreClaim rebuilds a claim. Only stores (and tests narrowing a claim) call it.
func RestoreClaim(lockToken uuid.UUID, entries []*Entry) *Claim {
	return &Claim{lockToken: lockToken, entries: entries}
}

func (c *Claim) LockToken() uuid.UUID { return c.lockToken }
func (c *Claim) Entries() []*Entry    { return c.entries }
func (c *Claim) IsEmpty() bool        { return len(c.entries) == 0 }

func (c *Claim) EntryIDs() []int64 {
	ids := make([]int64, len(c.entries))
	for i, entry := range c.entries {
		ids[i] = entry.ID()
	}
	return ids
}

// Settle matches a consumer's results to the claim's entries by event ID. An
// entry without a result is retried.
func (c *Claim) Settle(results []Result) {
	byEventID := make(map[uuid.UUID]*Result, len(results))
	for i := range results {
		byEventID[results[i].EventID] = &results[i]
	}
	for _, entry := range c.entries {
		entry.Settle(byEventID[entry.EventID()])
	}
}
