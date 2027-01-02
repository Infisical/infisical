package models

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

var durationPattern = regexp.MustCompile(`(?i)^(-?(?:\d+)?\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$`)

// ParseDuration reads the duration strings policies and requests carry ("30m", "4h", "7d"), with the units
// and spelling the `ms` npm package accepts. A bare number is milliseconds.
func ParseDuration(value string) (time.Duration, bool) {
	if len(value) > 100 {
		return 0, false
	}
	match := durationPattern.FindStringSubmatch(value)
	if match == nil {
		return 0, false
	}
	amount, err := strconv.ParseFloat(match[1], 64)
	if err != nil {
		return 0, false
	}
	unit := time.Millisecond
	switch strings.ToLower(match[2]) {
	case "years", "year", "yrs", "yr", "y":
		unit = time.Duration(365.25 * 24 * float64(time.Hour))
	case "weeks", "week", "w":
		unit = 7 * 24 * time.Hour
	case "days", "day", "d":
		unit = 24 * time.Hour
	case "hours", "hour", "hrs", "hr", "h":
		unit = time.Hour
	case "minutes", "minute", "mins", "min", "m":
		unit = time.Minute
	case "seconds", "second", "secs", "sec", "s":
		unit = time.Second
	}
	return time.Duration(amount * float64(unit)), true
}
