package models

import (
	"regexp"
	"strings"
)

const keySchemaMaxLength = 255

// KeySchemaMessage is the TS KeySchemaSchema refinement message.
const KeySchemaMessage = "Key schema must include exactly one {{secretKey}} placeholder. It can also include {{environment}} placeholders. Only alphanumeric characters (a-z, A-Z, 0-9), dashes (-), underscores (_), and slashes (/) are allowed besides the placeholders."

var keySchemaContent = regexp.MustCompile(`^([a-zA-Z0-9_\-/]|\{\{secretKey\}\}|\{\{environment\}\})*$`)

// KeySchemaProblem reports why a key schema is refused ("" when it is accepted). The schema is
// trimmed first; an empty schema means none.
func KeySchemaProblem(schema string) string {
	schema = strings.TrimSpace(schema)
	if schema == "" {
		return ""
	}
	if len(schema) > keySchemaMaxLength {
		return "String must contain at most 255 character(s)"
	}
	if !keySchemaContent.MatchString(schema) || !strings.Contains(schema, "{{secretKey}}") {
		return KeySchemaMessage
	}
	return ""
}

// KeyWithSchema renders a destination key from a secret key, as getKeyWithSchema does.
func KeyWithSchema(key, environment, schema string) string {
	if schema == "" {
		return key
	}
	out := strings.ReplaceAll(schema, "{{secretKey}}", key)
	return strings.ReplaceAll(out, "{{environment}}", environment)
}

// PreservesFolderStructureWithSchema refuses a key schema containing "/" when the folder
// structure is preserved, because the destination path would then be ambiguous.
func PreservesFolderStructureWithSchema(schema string) bool {
	return !strings.Contains(schema, "/")
}
