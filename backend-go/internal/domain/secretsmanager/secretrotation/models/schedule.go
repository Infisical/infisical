package models

import "time"

// RotateAtUTC is the time of day a rotation runs. In rotation development mode minutes are read
// as seconds and intervals as minutes, so a schedule can be watched in real time.
type RotateAtUTC struct {
	Hours   int
	Minutes int
}

func (r RotateAtUTC) valid() bool {
	return r.Hours >= 0 && r.Hours <= 23 && r.Minutes >= 0 && r.Minutes <= 59
}

// Clock decides the schedule mode; production runs on days, development mode on minutes.
type Clock struct {
	Now             func() time.Time
	DevelopmentMode bool
	TestMode        bool
}

func (c Clock) now() time.Time {
	if c.Now == nil {
		return time.Now()
	}
	return c.Now()
}

// NextCronRun is the next time the daily queueing job fires for rotateAt (getNextUtcRotationInterval).
func (c Clock) NextCronRun(rotateAt RotateAtUTC) time.Time {
	now := c.now().UTC()
	if c.DevelopmentMode {
		if c.TestMode {
			return now.Add(365 * 24 * time.Hour)
		}
		return time.Date(now.Year(), now.Month(), now.Day(), now.Hour(), now.Minute()+1, rotateAt.Minutes, 0, time.UTC)
	}
	return time.Date(now.Year(), now.Month(), now.Day()+1, rotateAt.Hours, rotateAt.Minutes, 0, 0, time.UTC)
}

// ScheduleInput is what decides the next rotation time (calculateNextRotationAt).
type ScheduleInput struct {
	IsAutoRotationEnabled bool
	RotationInterval      int
	RotateAt              RotateAtUTC
	Status                Status
	LastRotatedAt         time.Time
	IsManualRotation      bool
}

// NextRotationAt is nil when auto rotation is off. A manual rotation after the daily slot pads
// one more period so a full interval always passes before the next rotation.
func (c Clock) NextRotationAt(in ScheduleInput) *time.Time {
	if !in.IsAutoRotationEnabled {
		return nil
	}
	if in.Status == StatusFailed {
		next := c.NextCronRun(in.RotateAt)
		return &next
	}
	last := in.LastRotatedAt.UTC()
	if c.DevelopmentMode {
		base := last.Add(time.Duration(in.RotationInterval) * time.Minute)
		next := time.Date(base.Year(), base.Month(), base.Day(), base.Hour(), base.Minute(), in.RotateAt.Minutes, 0, time.UTC)
		if in.IsManualRotation && last.Second() >= in.RotateAt.Minutes {
			next = next.Add(time.Minute)
		}
		return &next
	}
	days := in.RotationInterval
	afterSlot := last.Hour() > in.RotateAt.Hours ||
		(last.Hour() == in.RotateAt.Hours && last.Minute() >= in.RotateAt.Minutes)
	if in.IsManualRotation && afterSlot {
		days++
	}
	next := time.Date(last.Year(), last.Month(), last.Day()+days, in.RotateAt.Hours, in.RotateAt.Minutes, 0, 0, time.UTC)
	return &next
}
