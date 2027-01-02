package models

import (
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

type RotateAtUTC struct{ Hours, Minutes int }

type RotationTiming struct{ Development, Test bool }

type RotationSchedule struct {
	days int
	at   RotateAtUTC
}

func NewRotationSchedule(days int, at RotateAtUTC) (RotationSchedule, error) {
	if days < 1 || days > 365 {
		return RotationSchedule{}, errutil.BadRequest("Rotation interval must be a whole number of days from 1 to 365")
	}
	if at.Hours < 0 || at.Hours > 23 || at.Minutes < 0 || at.Minutes > 59 {
		return RotationSchedule{}, errutil.BadRequest("Rotation time must be an hour from 0 to 23 and a minute from 0 to 59, in UTC")
	}
	return RotationSchedule{days: days, at: at}, nil
}

func (s RotationSchedule) Interval() int   { return s.days }
func (s RotationSchedule) At() RotateAtUTC { return s.at }

func (s RotationSchedule) NextRunAfter(last time.Time, manual bool, timing RotationTiming) time.Time {
	last = last.UTC()
	if timing.Development {
		next := last.Add(time.Duration(s.days) * time.Minute).Truncate(time.Minute).Add(time.Duration(s.at.Minutes) * time.Second)
		if manual && last.Second() >= s.at.Minutes {
			next = next.Add(time.Minute)
		}
		return next
	}
	slot := time.Date(last.Year(), last.Month(), last.Day(), s.at.Hours, s.at.Minutes, 0, 0, time.UTC)
	days := s.days
	if manual && !last.Before(slot) {
		days++
	}
	return slot.AddDate(0, 0, days)
}

func (t RotationTiming) NextSlot(now time.Time, at RotateAtUTC) time.Time {
	now = now.UTC()
	if t.Development {
		if t.Test {
			return now.Add(365 * 24 * time.Hour)
		}
		return now.Truncate(time.Minute).Add(time.Minute + time.Duration(at.Minutes)*time.Second)
	}
	return time.Date(now.Year(), now.Month(), now.Day()+1, at.Hours, at.Minutes, 0, 0, time.UTC)
}

type RotationScheduleChange struct {
	Interval *int
	At       *RotateAtUTC
}

func (s RotationSchedule) with(change RotationScheduleChange) (RotationSchedule, error) {
	days, at := s.days, s.at
	if change.Interval != nil {
		days = *change.Interval
	}
	if change.At != nil {
		at = *change.At
	}
	return NewRotationSchedule(days, at)
}

type RotationChangeKind string

const (
	RotationNone       RotationChangeKind = "none"
	RotationPause      RotationChangeKind = "pause"
	RotationResume     RotationChangeKind = "resume"
	RotationReschedule RotationChangeKind = "reschedule"
	RotationCreate     RotationChangeKind = "create"
)

type RotationChange struct {
	Kind     RotationChangeKind
	Schedule RotationScheduleChange
}

func PlanRotationChange(newCredentials bool, enabled *bool, change *RotationScheduleChange, existing *CredentialRotation) (RotationChange, error) {
	if enabled != nil && !*enabled {
		if existing != nil && !newCredentials {
			return RotationChange{Kind: RotationPause}, nil
		}
		return RotationChange{Kind: RotationNone}, nil
	}
	var schedule RotationScheduleChange
	if change != nil {
		schedule = *change
	}
	if existing != nil {
		if newCredentials {
			prior := existing.Record().Schedule
			if schedule.Interval == nil {
				days := prior.Interval()
				schedule.Interval = &days
			}
			if schedule.At == nil {
				at := prior.At()
				schedule.At = &at
			}
			return RotationChange{Kind: RotationResume, Schedule: schedule}, nil
		}
		if enabled != nil && *enabled {
			return RotationChange{Kind: RotationResume, Schedule: schedule}, nil
		}
		if change != nil {
			return RotationChange{Kind: RotationReschedule, Schedule: schedule}, nil
		}
	} else if enabled != nil && *enabled && change != nil {
		if schedule.Interval == nil || *schedule.Interval == 0 || schedule.At == nil {
			return RotationChange{}, errutil.BadRequest("Rotation interval and schedule are required when enabling rotation")
		}
		return RotationChange{Kind: RotationCreate, Schedule: schedule}, nil
	}
	return RotationChange{Kind: RotationNone}, nil
}
