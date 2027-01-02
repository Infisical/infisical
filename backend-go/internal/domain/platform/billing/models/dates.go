package models

import (
	"math"
	"time"
)

const day = 24 * time.Hour

// Dates are formatted for display in UTC, the timezone the server runs in. The License Server
// sends unix seconds, except entitlement product dates (ISO strings).

// LongDate formats unix seconds as "August 16, 2026"; nil when the date is absent.
func LongDate(unixSeconds *float64) *string {
	if unixSeconds == nil || *unixSeconds == 0 {
		return nil
	}
	formatted := longFromTime(unixTime(*unixSeconds))
	return &formatted
}

// ShortDate formats unix seconds as "Aug 16", for the next-charge line, where the year is noise.
func ShortDate(unixSeconds *float64) *string {
	if unixSeconds == nil || *unixSeconds == 0 {
		return nil
	}
	formatted := unixTime(*unixSeconds).Format("Jan 2")
	return &formatted
}

// LongDateFromISO formats an ISO timestamp; nil when it is absent or unreadable.
func LongDateFromISO(iso string) *string {
	parsed, ok := parseISO(iso)
	if !ok {
		return nil
	}
	formatted := longFromTime(parsed)
	return &formatted
}

// DaysUntil is whole days left, rounded up and never negative.
func DaysUntil(unixSeconds *float64, now time.Time) *int {
	if unixSeconds == nil || *unixSeconds == 0 {
		return nil
	}
	days := daysCeil(unixTime(*unixSeconds).Sub(now))
	return &days
}

// DaysSince is whole days gone, rounded down and never negative.
func DaysSince(unixSeconds *float64, now time.Time) *int {
	if unixSeconds == nil || *unixSeconds == 0 {
		return nil
	}
	days := max(0, int(math.Floor(float64(now.Sub(unixTime(*unixSeconds)))/float64(day))))
	return &days
}

func daysCeil(left time.Duration) int {
	return max(0, int(math.Ceil(float64(left)/float64(day))))
}

func unixTime(seconds float64) time.Time {
	return time.UnixMilli(int64(seconds * 1000)).UTC()
}

func longFromTime(t time.Time) string { return t.UTC().Format("January 2, 2006") }

func parseISO(iso string) (time.Time, bool) {
	if iso == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05", "2006-01-02"} {
		if parsed, err := time.Parse(layout, iso); err == nil {
			return parsed.UTC(), true
		}
	}
	return time.Time{}, false
}
