// Package template ports backend/src/lib/template and the subset of Handlebars the backend renders
// (secret sync key schemas, PKI sync certificate names, dynamic secret statements, permission templates).
package template

import "strings"

// RawValueByDot walks obj along a dot-separated path. ok is false only when the path is absent:
// nil, false, 0 and "" are values. Only maps are walked; an array is returned but never indexed into.
func RawValueByDot(obj map[string]any, path string) (value any, ok bool) {
	if len(obj) == 0 {
		return nil, false
	}
	var current any = obj
	for _, part := range strings.Split(path, ".") {
		object, isObject := current.(map[string]any)
		if !isObject {
			return nil, false
		}
		current, ok = object[part]
		if !ok {
			return nil, false
		}
	}
	return current, true
}

// ValueByDot is RawValueByDot restricted to strings, numbers and booleans; anything else, or an
// absent path, yields defaultValue.
func ValueByDot(obj map[string]any, path string, defaultValue any) any {
	value, ok := RawValueByDot(obj, path)
	if !ok {
		return defaultValue
	}
	switch value.(type) {
	case string, bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
		return value
	}
	return defaultValue
}
