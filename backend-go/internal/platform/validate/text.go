package validate

import "strings"

// IsValidUsernameTemplateCharacters is the character set of a dynamic secret username template,
// such as {{randomUsername}} or {{identity.name}}. The template's expressions are checked
// separately by the template package.
var IsValidUsernameTemplateCharacters = Characters(
	AlphaNumeric, Underscore, Hyphen, OpenBrace, CloseBrace, CloseBracket, OpenBracket, Fullstop,
	SingleQuote, Spaces, Pipe, OpenParen, CloseParen, DoubleQuote,
)

// MaxUsernameTemplateLength is measured after trimming.
const MaxUsernameTemplateLength = 255

// TrimmedOrAbsent trims an optional string field and treats a blank one as absent, so that ""
// and "   " from a form mean "not provided" rather than an empty value.
func TrimmedOrAbsent(value *string) *string {
	if value == nil {
		return nil
	}
	trimmed := strings.TrimSpace(*value)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

// IsAllowedUsernameTemplateExpression reports whether a dynamic secret username template may use the
// expression, as in {{randomUsername}}. The template helpers (replace, truncate, ...) are allowed by
// the template package itself.
func IsAllowedUsernameTemplateExpression(expression string) bool {
	switch expression {
	case "randomUsername", "unixTimestamp", "identity.name", "dynamicSecret.name", "dynamicSecret.type":
		return true
	}
	return false
}
