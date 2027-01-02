package models

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestRotationSchedule_NextRunAfter(t *testing.T) {
	at := RotateAtUTC{Hours: 10, Minutes: 30}
	for _, days := range []int{0, 366} {
		_, err := NewRotationSchedule(days, at)
		require.ErrorContains(t, err, "from 1 to 365")
	}
	for _, invalid := range []RotateAtUTC{{Hours: 24}, {Minutes: -1}} {
		_, err := NewRotationSchedule(1, invalid)
		require.ErrorContains(t, err, "in UTC")
	}
	schedule, err := NewRotationSchedule(2, at)
	require.NoError(t, err)
	now := time.Date(2030, time.January, 30, 10, 30, 38, 0, time.UTC)
	require.Equal(t, time.Date(2030, 2, 1, 10, 30, 0, 0, time.UTC), schedule.NextRunAfter(now, false, RotationTiming{}))
	require.Equal(t, time.Date(2030, 2, 2, 10, 30, 0, 0, time.UTC), schedule.NextRunAfter(now, true, RotationTiming{}))
	require.Equal(t, time.Date(2030, 1, 30, 10, 33, 30, 0, time.UTC), schedule.NextRunAfter(now, true, RotationTiming{Development: true}))
	require.Equal(t, now.Add(365*24*time.Hour), (RotationTiming{Development: true, Test: true}).NextSlot(now, at))
}

func TestCredentialRotation_TracksScheduleAndAttempts(t *testing.T) {
	now := time.Date(2030, 1, 1, 19, 0, 0, 0, time.UTC)
	at := RotateAtUTC{Hours: 8}
	schedule, err := NewRotationSchedule(3, at)
	require.NoError(t, err)
	rotation, err := NewCredentialRotation(&CredentialRotationRecord{
		ConnectionID: uuid.New(), Strategy: RotationStrategyAzureClientSecret, Schedule: schedule,
		EncryptedConfig: []byte("config"), EncryptedGenerated: []byte("initial"),
	}, now, RotationTiming{})
	require.NoError(t, err)
	initial := rotation.Record()
	require.Equal(t, RotationStatusSuccess, initial.Status)
	require.Equal(t, 1, rotation.InactiveIndex())
	rotation.Pause()
	require.Nil(t, rotation.Record().NextRotationAt)
	invalid := 366
	before := rotation.Record()
	require.Error(t, rotation.Resume(RotationScheduleChange{Interval: &invalid}, now, RotationTiming{}))
	require.Equal(t, before, rotation.Record())
	days := 3
	require.NoError(t, rotation.Resume(RotationScheduleChange{Interval: &days}, now, RotationTiming{}))
	require.Equal(t, time.Date(2030, 1, 4, 8, 0, 0, 0, time.UTC), *rotation.Record().NextRotationAt)
	at.Hours = 9
	require.NoError(t, rotation.Reschedule(RotationScheduleChange{At: &at}, now, RotationTiming{}))
	require.Equal(t, 9, rotation.Record().NextRotationAt.Hour())
	outcome := RotationOutcome{Now: now.Add(time.Hour), JobID: "failed-job", Enabled: true}
	rotation.RecordFailure(outcome, []byte("message"))
	failed := rotation.Record()
	require.Equal(t, initial.LastRotatedAt, failed.LastRotatedAt)
	require.Equal(t, initial.EncryptedGenerated, failed.EncryptedGenerated)
	require.Equal(t, time.Date(2030, 1, 2, 9, 0, 0, 0, time.UTC), *failed.NextRotationAt)
	outcome.JobID = "successful-job"
	outcome.Enabled = false
	rotation.RecordSuccess(outcome, []byte("next"))
	success := rotation.Record()
	require.Equal(t, RotationStatusSuccess, success.Status)
	require.Equal(t, "successful-job", *success.LastJobID)
	require.Nil(t, success.EncryptedMessage)
	require.Nil(t, success.NextRotationAt)
	require.Equal(t, 1, success.ActiveIndex)
	require.True(t, rotation.IsStale(outcome.Now))
}

func TestPlanRotationChange_HandlesPartialSchedules(t *testing.T) {
	on, off, interval := true, false, 60
	at := RotateAtUTC{Hours: 18}
	schedule, err := NewRotationSchedule(30, at)
	require.NoError(t, err)
	existing := RestoreCredentialRotation(&CredentialRotationRecord{Schedule: schedule})
	partial := &RotationScheduleChange{Interval: &interval}
	tests := []struct {
		name        string
		replacement bool
		enabled     *bool
		schedule    *RotationScheduleChange
		existing    *CredentialRotation
		kind        RotationChangeKind
	}{
		{"nothing", false, nil, nil, nil, RotationNone},
		{"pause", false, &off, partial, existing, RotationPause},
		{"already paused for replacement", true, &off, partial, existing, RotationNone},
		{"resume replacement", true, nil, partial, existing, RotationResume},
		{"explicit resume", false, &on, nil, existing, RotationResume},
		{"reschedule", false, nil, partial, existing, RotationReschedule},
		{"complete create", false, &on, &RotationScheduleChange{Interval: &interval, At: &at}, nil, RotationCreate},
		{"enabled without schedule", false, &on, nil, nil, RotationNone},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := PlanRotationChange(tc.replacement, tc.enabled, tc.schedule, tc.existing)
			require.NoError(t, err)
			require.Equal(t, tc.kind, got.Kind)
			if tc.replacement && got.Kind == RotationResume {
				require.Equal(t, at, *got.Schedule.At)
			}
		})
	}
	_, err = PlanRotationChange(false, &on, partial, nil)
	require.ErrorContains(t, err, "Rotation interval and schedule are required")
}
