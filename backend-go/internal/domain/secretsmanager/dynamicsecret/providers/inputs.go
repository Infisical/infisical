package providers

import (
	"fmt"
	"strings"
)

// Reading fields from decoded JSON. Shape errors here mean stored inputs were not validated, so they
// surface as plain errors that the caller wraps in its provider message.

func str(in Inputs, key string) string {
	v, _ := in[key].(string)
	return v
}

func optStr(in Inputs, key string) (string, bool) {
	v, ok := in[key].(string)
	return v, ok && v != ""
}

func num(in Inputs, key string) (float64, bool) {
	switch v := in[key].(type) {
	case float64:
		return v, true
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	default:
		return 0, false
	}
}

func boolean(in Inputs, key string, fallback bool) bool {
	v, ok := in[key].(bool)
	if !ok {
		return fallback
	}
	return v
}

func strList(in Inputs, key string) []string {
	raw, _ := in[key].([]any)
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func requireStr(in Inputs, key string) (string, error) {
	v, ok := in[key].(string)
	if !ok || strings.TrimSpace(v) == "" {
		return "", fmt.Errorf("%s is required", key)
	}
	return strings.TrimSpace(v), nil
}
