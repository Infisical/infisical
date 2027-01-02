package config

// ParseMs reads a duration string the way the npm `ms` package does, in milliseconds; ok is false where
// `ms` returns undefined.
func ParseMs(val string) (ms float64, ok bool) { return parseMs(val) }
