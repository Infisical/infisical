package models

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

var msPattern = regexp.MustCompile(`(?i)^(-?(?:\d+)?\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$`)

const (
	msDay  = 24 * time.Hour
	msYear = time.Duration(365.25 * float64(msDay))

	MinTTL = time.Minute
	MaxTTL = 10 * msYear
)

// ParseDuration reads a duration the way the `ms` npm package does ("1h", "30m", "2 days", "3600000").
func ParseDuration(value string) (time.Duration, bool) {
	if value == "" || len(value) > 100 {
		return 0, false
	}
	match := msPattern.FindStringSubmatch(value)
	if match == nil {
		return 0, false
	}
	n, err := strconv.ParseFloat(match[1], 64)
	if err != nil {
		return 0, false
	}
	var unit time.Duration
	switch strings.ToLower(match[2]) {
	case "years", "year", "yrs", "yr", "y":
		unit = msYear
	case "weeks", "week", "w":
		unit = 7 * msDay
	case "days", "day", "d":
		unit = msDay
	case "hours", "hour", "hrs", "hr", "h":
		unit = time.Hour
	case "minutes", "minute", "mins", "min", "m":
		unit = time.Minute
	case "seconds", "second", "secs", "sec", "s":
		unit = time.Second
	default:
		unit = time.Millisecond
	}
	return time.Duration(math.Round(n * float64(unit))), true
}

// MustParseTTL parses a TTL or fails with the TS ms() error.
func MustParseTTL(value string) (time.Duration, error) {
	d, ok := ParseDuration(value)
	if !ok {
		return 0, errutil.BadRequest("Invalid date format string: %s", value)
	}
	return d, nil
}

// ValidateTTL applies the route-level TTL rule. ms() throws on an empty string (a 400) and yields
// undefined for any other unparsable value, which passes the TS range comparisons, so that is no issue.
func ValidateTTL(value string) (issue string, err error) {
	if value == "" {
		return "", errutil.BadRequest("Invalid date format string: ")
	}
	d, ok := ParseDuration(value)
	if !ok {
		return "", nil
	}
	if d < MinTTL {
		return "TTL must be a greater than 1min", nil
	}
	if d > MaxTTL {
		return "TTL must be less than 10 years", nil
	}
	return "", nil
}
