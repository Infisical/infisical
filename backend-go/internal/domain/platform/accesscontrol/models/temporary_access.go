package models

import (
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

// TemporaryAccess says when a role assignment or privilege applies. Permanent access always applies;
// temporary access applies until its end time, and never when it has no end time.
type TemporaryAccess struct {
	isTemporary bool
	endsAt      *time.Time
}

func RestoreTemporaryAccess(isTemporary bool, endsAt *time.Time) TemporaryAccess {
	return TemporaryAccess{isTemporary: isTemporary, endsAt: endsAt}
}

func (a TemporaryAccess) IsActive(now time.Time) bool {
	if !a.isTemporary {
		return true
	}
	return a.endsAt != nil && now.Before(*a.endsAt)
}

// Window is the period of a time-bound grant.
type Window struct {
	Range    string
	StartsAt time.Time
	EndsAt   time.Time
}

// TemporaryWindow builds the window that lasts rangeText ("1h", "7d") from startsAt. A missing start or
// a range that does not parse is refused with the caller's message.
func TemporaryWindow(rangeText string, startsAt *time.Time, refusal string) (Window, error) {
	duration, ok := ParseRange(rangeText)
	if rangeText == "" || startsAt == nil || !ok {
		return Window{}, errutil.BadRequest("%s", refusal)
	}
	return Window{Range: rangeText, StartsAt: *startsAt, EndsAt: startsAt.Add(duration)}, nil
}

var rangePattern = regexp.MustCompile(`(?i)^(-?(?:\d+)?\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|months?|mo|years?|yrs?|y)?$`)

// ParseRange reads a duration the way the `ms` npm package does, since stored ranges and API inputs
// use its format: a number with an optional unit, milliseconds when there is none.
func ParseRange(text string) (time.Duration, bool) {
	if len(text) == 0 || len(text) > 100 {
		return 0, false
	}
	match := rangePattern.FindStringSubmatch(text)
	if match == nil {
		return 0, false
	}
	amount, err := strconv.ParseFloat(match[1], 64)
	if err != nil {
		return 0, false
	}

	const day = 24 * float64(time.Hour)
	const year = 365.25 * day
	var unit float64
	switch strings.ToLower(match[2]) {
	case "years", "year", "yrs", "yr", "y":
		unit = year
	case "months", "month", "mo":
		unit = year / 12
	case "weeks", "week", "w":
		unit = 7 * day
	case "days", "day", "d":
		unit = day
	case "hours", "hour", "hrs", "hr", "h":
		unit = float64(time.Hour)
	case "minutes", "minute", "mins", "min", "m":
		unit = float64(time.Minute)
	case "seconds", "second", "secs", "sec", "s":
		unit = float64(time.Second)
	default:
		unit = float64(time.Millisecond)
	}
	return time.Duration(amount * unit), true
}
