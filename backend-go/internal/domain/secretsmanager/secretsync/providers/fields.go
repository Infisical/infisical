// Package providers registers the destination configuration rules of each kept sync destination
// (the DestinationConfigSchema of each TS provider). Importing it for its side effect registers
// them. Destinations github..zabbix are registered by the secret-sync-providers unit.
package providers

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// field is one destinationConfig key and its Zod rules.
type field struct {
	name     string
	optional bool
	trim     bool
	// emptyMessage is the min(1) message; "" when the field may be empty.
	emptyMessage string
	max          int
	maxMessage   string
	pattern      *regexp.Regexp
	patternMsg   string
	// anyType keeps the value whatever its type (enums, booleans and arrays the destination reads).
	anyType bool
}

func invalid(message, name string) error {
	return errutil.Invalid(message, "destinationConfig", name)
}

func jsonType(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64, int:
		return "number"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	default:
		return "string"
	}
}

// parse keeps only the declared keys, as a Zod object does, and applies each field's rules.
func parse(config map[string]any, fields ...field) (map[string]any, error) {
	out := map[string]any{}
	for _, f := range fields {
		raw, present := config[f.name]
		if !present || raw == nil {
			if f.optional {
				continue
			}
			return nil, invalid("Required", f.name)
		}
		if f.anyType {
			out[f.name] = raw
			continue
		}
		value, ok := raw.(string)
		if !ok {
			return nil, invalid(fmt.Sprintf("Expected string, received %s", jsonType(raw)), f.name)
		}
		if f.trim {
			value = strings.TrimSpace(value)
		}
		if f.emptyMessage != "" && value == "" {
			return nil, invalid(f.emptyMessage, f.name)
		}
		if f.max > 0 && len(value) > f.max {
			msg := f.maxMessage
			if msg == "" {
				msg = fmt.Sprintf("String must contain at most %d character(s)", f.max)
			}
			return nil, invalid(msg, f.name)
		}
		if f.pattern != nil && !f.pattern.MatchString(value) {
			return nil, invalid(f.patternMsg, f.name)
		}
		out[f.name] = value
	}
	return out, nil
}
