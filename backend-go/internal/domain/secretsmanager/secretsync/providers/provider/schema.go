package provider

import (
	"regexp"
	"strings"
)

var keySchemaToken = regexp.MustCompile(`\{\{\s*(secretKey|environment)\s*\}\}`)

const secretKeyToken = "{{secretKey}}"

// renderSchemaPattern fills {{environment}} and normalizes {{secretKey}}, as TS compiles the
// Handlebars template with secretKey mapped to itself.
func renderSchemaPattern(schema, environment string) string {
	return keySchemaToken.ReplaceAllStringFunc(schema, func(token string) string {
		if strings.Contains(token, "environment") {
			return environment
		}
		return secretKeyToken
	})
}

// MatchesSchema reports whether a destination key could have been written by a sync with this key
// schema, so deletions leave keys that belong to something else alone (matchesSchema in TS).
func MatchesSchema(key, environment, schema string) bool {
	if schema == "" {
		return true
	}
	pattern := renderSchemaPattern(schema, environment)
	if !strings.Contains(pattern, secretKeyToken) {
		return key == pattern
	}
	parts := strings.Split(pattern, secretKeyToken)
	prefix, suffix := parts[0], parts[len(parts)-1]
	if prefix == "" && suffix == "" {
		return true
	}
	if !strings.HasPrefix(key, prefix) || !strings.HasSuffix(key, suffix) {
		return false
	}
	if len(key) < len(prefix)+len(suffix) {
		return false
	}
	portion := key[len(prefix) : len(key)-len(suffix)]
	if (strings.Contains(prefix, "/") || strings.Contains(suffix, "/")) && strings.Contains(portion, "/") {
		return false
	}
	return true
}
