package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const GeneratedCredentialSlots = 2

type CredentialRotationRecord struct {
	ID, ConnectionID                                      uuid.UUID
	Strategy                                              RotationStrategy
	Schedule                                              RotationSchedule
	Status                                                RotationStatus
	LastAttemptedAt, LastRotatedAt, NextRotationAt        *time.Time
	LastJobID                                             *string
	ActiveIndex                                           int
	EncryptedConfig, EncryptedGenerated, EncryptedMessage []byte
	CreatedAt, UpdatedAt                                  time.Time
}

type RotationFields struct {
	Interval, Time, NextRun, Attempt, Generated, Message bool
}

type CredentialRotation struct {
	record CredentialRotationRecord
	fields RotationFields
}

func NewCredentialRotation(record *CredentialRotationRecord, now time.Time, timing RotationTiming) (*CredentialRotation, error) {
	if _, err := NewRotationSchedule(record.Schedule.Interval(), record.Schedule.At()); err != nil {
		return nil, err
	}
	if record.ConnectionID == uuid.Nil || record.Strategy == "" || len(record.EncryptedConfig) == 0 || len(record.EncryptedGenerated) == 0 {
		return nil, errutil.BadRequest("Credential rotation requires a connection, strategy and encrypted credentials")
	}
	rec := CredentialRotationRecord{
		ID: uuid.New(), ConnectionID: record.ConnectionID, Strategy: record.Strategy, Schedule: record.Schedule,
		Status: RotationStatusSuccess, LastAttemptedAt: &now, LastRotatedAt: &now,
		EncryptedConfig: record.EncryptedConfig, EncryptedGenerated: record.EncryptedGenerated,
		CreatedAt: now, UpdatedAt: now,
	}
	next := rec.Schedule.NextRunAfter(now, true, timing)
	rec.NextRotationAt = &next
	return RestoreCredentialRotation(&rec), nil
}

func RestoreCredentialRotation(rec *CredentialRotationRecord) *CredentialRotation {
	return &CredentialRotation{record: *rec}
}

func (r *CredentialRotation) Record() CredentialRotationRecord { return r.record }
func (r *CredentialRotation) Changed() RotationFields          { return r.fields }
func (r *CredentialRotation) InactiveIndex() int {
	return (r.record.ActiveIndex + 1) % GeneratedCredentialSlots
}

func (r *CredentialRotation) setNext(next *time.Time) {
	r.record.NextRotationAt = next
	r.fields.NextRun = true
}

func (r *CredentialRotation) Pause() { r.setNext(nil) }

func (r *CredentialRotation) Resume(change RotationScheduleChange, now time.Time, timing RotationTiming) error {
	if r.record.NextRotationAt != nil {
		return r.Reschedule(change, now, timing)
	}
	if err := r.changeSchedule(change); err != nil {
		return err
	}
	last := now
	if r.record.LastRotatedAt != nil {
		last = *r.record.LastRotatedAt
	}
	r.nextFrom(last, now, timing)
	return nil
}

func (r *CredentialRotation) Reschedule(change RotationScheduleChange, now time.Time, timing RotationTiming) error {
	if change.Interval == nil && change.At == nil {
		return nil
	}
	if err := r.changeSchedule(change); err != nil {
		return err
	}
	if r.record.LastRotatedAt != nil {
		r.nextFrom(*r.record.LastRotatedAt, now, timing)
	}
	return nil
}

func (r *CredentialRotation) changeSchedule(change RotationScheduleChange) error {
	schedule, err := r.record.Schedule.with(change)
	if err != nil {
		return err
	}
	r.record.Schedule = schedule
	r.fields.Interval = r.fields.Interval || change.Interval != nil
	r.fields.Time = r.fields.Time || change.At != nil
	return nil
}

func (r *CredentialRotation) nextFrom(last, now time.Time, timing RotationTiming) {
	next := r.record.Schedule.NextRunAfter(last, false, timing)
	if r.record.Status == RotationStatusFailed {
		next = timing.NextSlot(now, r.record.Schedule.At())
	}
	r.setNext(&next)
}

type RotationOutcome struct {
	Now             time.Time
	JobID           string
	Enabled, Manual bool
	Timing          RotationTiming
}

func (r *CredentialRotation) attempt(status RotationStatus, outcome RotationOutcome) {
	r.record.Status, r.record.LastAttemptedAt, r.record.LastJobID = status, &outcome.Now, &outcome.JobID
	r.fields.Attempt = true
}

func (r *CredentialRotation) RecordSuccess(outcome RotationOutcome, encryptedGenerated []byte) {
	r.attempt(RotationStatusSuccess, outcome)
	r.record.ActiveIndex, r.record.LastRotatedAt = r.InactiveIndex(), &outcome.Now
	r.record.EncryptedGenerated, r.record.EncryptedMessage = encryptedGenerated, nil
	r.fields.Generated, r.fields.Message = true, true
	if outcome.Enabled {
		next := r.record.Schedule.NextRunAfter(outcome.Now, outcome.Manual, outcome.Timing)
		r.setNext(&next)
	} else {
		r.Pause()
	}
}

func (r *CredentialRotation) RecordFailure(outcome RotationOutcome, encryptedMessage []byte) {
	r.attempt(RotationStatusFailed, outcome)
	if encryptedMessage != nil {
		r.record.EncryptedMessage = encryptedMessage
		r.fields.Message = true
	}
	if outcome.Enabled {
		next := outcome.Timing.NextSlot(outcome.Now, r.record.Schedule.At())
		r.setNext(&next)
	} else {
		r.Pause()
	}
}

func (r *CredentialRotation) IsStale(queuedAt time.Time) bool {
	return r.record.LastRotatedAt != nil && !r.record.LastRotatedAt.Before(queuedAt)
}
