package config

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// Issue is one rejected environment variable, in the shape of a Zod issue from env.ts.
type Issue struct {
	Path    string
	Message string
}

func (i Issue) String() string {
	if i.Path == "" {
		return i.Message
	}
	return i.Path + ": " + i.Message
}

// reader reads environment variables with the coercions the Zod schema in env.ts applies, and
// collects every issue so a boot failure names all of them at once.
type reader struct {
	lookup func(key string) (string, bool)
	issues []Issue
}

func (r *reader) fail(path, format string, args ...any) {
	r.issues = append(r.issues, Issue{Path: path, Message: fmt.Sprintf(format, args...)})
}

// raw is process.env[key]: the untouched value and whether the variable exists.
func (r *reader) raw(key string) (string, bool) {
	return r.lookup(key)
}

// trimmed is zpStr: the value with surrounding whitespace removed, and false when that leaves nothing.
func (r *reader) trimmed(key string) (string, bool) {
	val, _ := r.lookup(key)
	val = strings.TrimSpace(val)
	return val, val != ""
}

// str is zpStr(z.string().optional().default(def)).
func (r *reader) str(key, def string) string {
	if val, ok := r.trimmed(key); ok {
		return val
	}
	return def
}

// strFallback is zpStr(z.string().optional()).default(process.env[fallbackKey]): the fallback applies
// only when the variable is absent, and is taken as is.
func (r *reader) strFallback(key, fallbackKey string) string {
	if _, exists := r.raw(key); !exists {
		fallback, _ := r.raw(fallbackKey)
		return fallback
	}
	return r.str(key, "")
}

// strMax is zpStr(z.string().max(maxLen).optional()).
func (r *reader) strMax(key string, maxLen int) string {
	val := r.str(key, "")
	if jsLength(val) > maxLen {
		r.fail(key, "String must contain at most %d character(s)", maxLen)
	}
	return val
}

// strBool is zodStrBool.default(def): only the exact string "true" is true, and a variable that is
// set to anything else, the empty string included, is false.
func (r *reader) strBool(key string, def bool) bool {
	val, exists := r.raw(key)
	if !exists {
		return def
	}
	return val == "true"
}

// enumBool is z.enum(["true", "false"]).default("false").
func (r *reader) enumBool(key string) bool {
	return r.enum(key, "false", "true", "false") == "true"
}

// enum is z.enum(allowed).default(def). An empty def makes it optional.
func (r *reader) enum(key, def string, allowed ...string) string {
	val, exists := r.raw(key)
	if !exists {
		return def
	}
	for _, option := range allowed {
		if val == option {
			return val
		}
	}
	r.fail(key, "Invalid enum value. Expected '%s', received '%s'", strings.Join(allowed, "' | '"), val)
	return def
}

var jsDecimalNumber = regexp.MustCompile(`^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$`)

// jsNumber is JavaScript's Number(string) for the inputs an env var can reasonably hold: surrounding
// whitespace is ignored, the empty string is 0, and decimal, hex, octal and binary literals parse.
func jsNumber(val string) (float64, bool) {
	val = strings.TrimSpace(val)
	if val == "" {
		return 0, true
	}
	if len(val) > 2 && val[0] == '0' {
		base := 0
		switch val[1] {
		case 'x', 'X':
			base = 16
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		if base != 0 {
			n, err := strconv.ParseUint(val[2:], base, 64)
			return float64(n), err == nil
		}
	}
	if !jsDecimalNumber.MatchString(val) {
		return 0, false
	}
	n, err := strconv.ParseFloat(val, 64)
	return n, err == nil
}

// float is z.coerce.number().default(def).
func (r *reader) float(key string, def float64) float64 {
	val, exists := r.raw(key)
	if !exists {
		return def
	}
	n, ok := jsNumber(val)
	if !ok {
		r.fail(key, "Expected number, received nan")
		return def
	}
	return n
}

const noMax = math.MaxInt

// intRange is z.coerce.number().int().min(minVal).max(maxVal).default(def).
func (r *reader) intRange(key string, def, minVal, maxVal int) int {
	n := r.float(key, float64(def))
	if n != math.Trunc(n) || math.Abs(n) > 1<<53 {
		r.fail(key, "Expected integer, received float")
		return def
	}
	if n < float64(minVal) {
		r.fail(key, "Number must be greater than or equal to %d", minVal)
		return def
	}
	if maxVal != noMax && n > float64(maxVal) {
		r.fail(key, "Number must be less than or equal to %d", maxVal)
		return def
	}
	return int(n)
}

// integer reads a z.coerce.number() that Go holds as an int. env.ts accepts a fraction here, but
// every consumer needs a whole number (a port, a count), so a fraction is refused at boot.
func (r *reader) integer(key string, def int) int {
	return r.intRange(key, def, math.MinInt, noMax)
}

// jsLength is String.prototype.length: UTF-16 code units, which is what Zod's min and max count.
func jsLength(s string) int {
	n := 0
	for _, c := range s {
		n++
		if c > 0xFFFF {
			n++
		}
	}
	return n
}
