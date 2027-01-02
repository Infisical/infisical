package config

import (
	"math"
	"regexp"
	"strconv"
	"strings"
)

// TODO(port): the unit that owns backend/src/lib/ms should expose this; config only needs parsing.
var msPattern = regexp.MustCompile(`(?i)^(-?(?:\d+)?\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$`)

// parseMs is the npm `ms` package (v2) reading a duration string such as "10m" or "1.5h" into
// milliseconds. A bare number is milliseconds. ok is false where `ms` returns undefined or throws.
func parseMs(val string) (ms float64, ok bool) {
	if val == "" || len(val) > 100 {
		return 0, false
	}
	match := msPattern.FindStringSubmatch(val)
	if match == nil {
		return 0, false
	}
	n, err := strconv.ParseFloat(match[1], 64)
	if err != nil {
		return 0, false
	}
	const (
		second = 1000.0
		minute = 60 * second
		hour   = 60 * minute
		day    = 24 * hour
	)
	switch unit := strings.ToLower(match[2]); {
	case unit == "" || strings.HasPrefix(unit, "ms") || strings.HasPrefix(unit, "mil"):
		return n, true
	case strings.HasPrefix(unit, "s"):
		return n * second, true
	case strings.HasPrefix(unit, "m"):
		return n * minute, true
	case strings.HasPrefix(unit, "h"):
		return n * hour, true
	case strings.HasPrefix(unit, "d"):
		return n * day, true
	case strings.HasPrefix(unit, "w"):
		return n * 7 * day, true
	default:
		return n * 365.25 * day, true
	}
}

func msToSeconds(ms float64) int {
	return int(math.Floor(ms / 1000))
}

// ParseMs reads a duration the way the npm `ms` package does; ok is false where `ms` returns undefined or throws.
func ParseMs(val string) (ms float64, ok bool) { return parseMs(val) }
