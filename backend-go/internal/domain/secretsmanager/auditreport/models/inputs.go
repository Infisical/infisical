package models

import (
	"fmt"
	"math"
	"strings"
	"time"
)

// InputError is a refused report request field, for the 422 a client sees.
type InputError struct {
	Message string
	Path    []any
}

func (e *InputError) Error() string { return e.Message }

// RequestedConfig is one entry of a request before its inputs are checked.
type RequestedConfig struct {
	Type string
	// Inputs is nil when the request left inputs out.
	Inputs map[string]any
}

// ParseConfigs checks each requested type against allowed and normalizes its inputs. An entry
// without inputs stores {}; an entry with inputs gets every default filled, as the TS schemas do.
func ParseConfigs(requested []RequestedConfig, allowed []Type, now time.Time) ([]Config, error) {
	out := make([]Config, 0, len(requested))
	for i, r := range requested {
		typ, ok := allowedType(r.Type, allowed)
		if !ok {
			quoted := make([]string, 0, len(allowed))
			for _, a := range allowed {
				quoted = append(quoted, "'"+string(a)+"'")
			}
			return nil, &InputError{Message: "Invalid discriminator value. Expected " + strings.Join(quoted, " | "), Path: []any{"reports", i, "type"}}
		}
		inputs := map[string]any{}
		if r.Inputs != nil {
			var err *InputError
			if inputs, err = typ.normalize(r.Inputs, now); err != nil {
				err.Path = append([]any{"reports", i, "inputs"}, err.Path...)
				return nil, err
			}
		}
		out = append(out, Config{Type: typ, Inputs: inputs})
	}
	return out, nil
}

func allowedType(s string, allowed []Type) (Type, bool) {
	for _, a := range allowed {
		if string(a) == s {
			return a, true
		}
	}
	return "", false
}

func (t Type) normalize(in map[string]any, now time.Time) (map[string]any, *InputError) {
	switch t {
	case TypeStaleSecrets:
		days, err := intInput(in, "staleDays", 90, 1, 3650)
		return map[string]any{"staleDays": days}, err
	case TypeUpcomingRotations, TypeUpcomingReminders:
		days, err := intInput(in, "daysAhead", 7, 1, 365)
		return map[string]any{"daysAhead": days}, err
	case TypeSecretAccessLog:
		to, err := dateInput(in, "toDate", now)
		if err != nil {
			return nil, err
		}
		from, err := dateInput(in, "fromDate", to.Add(-30*24*time.Hour))
		if err != nil {
			return nil, err
		}
		return map[string]any{"fromDate": jsDate(from), "toDate": jsDate(to)}, nil
	default:
		return map[string]any{}, nil
	}
}

func intInput(in map[string]any, key string, def, minimum, maximum int) (int, *InputError) {
	raw, ok := in[key]
	if !ok || raw == nil {
		if ok {
			return 0, &InputError{Message: "Expected number, received null", Path: []any{key}}
		}
		return def, nil
	}
	n, isNumber := raw.(float64)
	switch {
	case !isNumber:
		return 0, &InputError{Message: fmt.Sprintf("Expected number, received %s", jsType(raw)), Path: []any{key}}
	case n != math.Trunc(n):
		return 0, &InputError{Message: "Expected integer, received float", Path: []any{key}}
	case n < float64(minimum):
		return 0, &InputError{Message: fmt.Sprintf("Number must be greater than or equal to %d", minimum), Path: []any{key}}
	case n > float64(maximum):
		return 0, &InputError{Message: fmt.Sprintf("Number must be less than or equal to %d", maximum), Path: []any{key}}
	}
	return int(n), nil
}

func dateInput(in map[string]any, key string, def time.Time) (time.Time, *InputError) {
	raw, ok := in[key]
	if !ok {
		return def, nil
	}
	invalid := &InputError{Message: "Invalid date", Path: []any{key}}
	switch v := raw.(type) {
	case float64:
		return time.UnixMilli(int64(v)).UTC(), nil
	case string:
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05", "2006-01-02"} {
			if t, err := time.Parse(layout, v); err == nil {
				return t.UTC(), nil
			}
		}
	}
	return time.Time{}, invalid
}

// jsDate formats t as JSON.stringify writes a Date.
func jsDate(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func jsType(v any) string {
	switch v.(type) {
	case string:
		return "string"
	case bool:
		return "boolean"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	}
	return "unknown"
}
