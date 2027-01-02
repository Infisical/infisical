package models

import (
	"errors"
	"time"
	"unicode/utf8"
)

const ResourceType = "secret.reminder"
const DueEvent = "secret.reminder.due"
const DateLayout = "2006-01-02"

type Record struct {
	ID               string
	SecretID         *string
	Message          *string
	RepeatDays       *int
	NextReminderDate time.Time
	FromDate         *time.Time
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

type Reminder struct{ record Record }

func RestoreReminder(r Record) Reminder {
	r.SecretID = clone(r.SecretID)
	r.Message = clone(r.Message)
	r.RepeatDays = clone(r.RepeatDays)
	r.FromDate = clone(r.FromDate)
	return Reminder{record: r}
}

func clone[T any](p *T) *T {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func (r Reminder) Record() Record { return RestoreReminder(r.record).record }

func (r Reminder) IsOccurrence(date time.Time) bool {
	return r.record.NextReminderDate.Equal(date)
}

func (r Reminder) NextOccurrence(now time.Time) (time.Time, bool) {
	if r.record.RepeatDays == nil || *r.record.RepeatDays <= 0 {
		return time.Time{}, false
	}
	return AdvanceDate(r.record.NextReminderDate, *r.record.RepeatDays, now), true
}

type ScheduleInput struct {
	Message    *string
	RepeatDays *int
	NextDate   *time.Time
	FromDate   *time.Time
}

func NewSchedule(in ScheduleInput, now time.Time) (Reminder, error) {
	if in.Message != nil && utf8.RuneCountInString(*in.Message) > 1024 {
		return Reminder{}, errors.New("message must be at most 1024 characters")
	}
	var next time.Time
	var from *time.Time
	if in.NextDate != nil {
		next = *in.NextDate
	}
	if in.RepeatDays != nil {
		if *in.RepeatDays < 1 {
			return Reminder{}, errors.New("repeatDays must be a positive number")
		}
		if in.FromDate != nil {
			from = in.FromDate
			next = *from
		} else {
			next = now.AddDate(0, 0, *in.RepeatDays)
		}
	}
	if next.IsZero() {
		return Reminder{}, errors.New("repeatDays must be a positive number")
	}
	return RestoreReminder(Record{Message: in.Message, RepeatDays: in.RepeatDays, NextReminderDate: next, FromDate: from}), nil
}

func DueWindow(now time.Time) (time.Time, time.Time) {
	today := now.UTC().Truncate(24 * time.Hour)
	return today.AddDate(0, 0, -7), today.Add(24*time.Hour - time.Millisecond)
}

func AdvanceDate(due time.Time, days int, now time.Time) time.Time {
	_, end := DueWindow(now)
	periods := 1
	if !due.After(end) {
		periods += int((end.UnixMilli()-due.UnixMilli())/int64((24*time.Hour)/time.Millisecond)) / days
	}
	return due.UTC().AddDate(0, 0, periods*days)
}
