package errutil

import (
	"fmt"
	"strings"
)

// UnionError is one failed branch of a z.union, as Zod nests it under "unionErrors".
type UnionError struct {
	Issues []Issue `json:"issues"`
	Name   string  `json:"name"`
}

// Issues wraps issues into a ValidationError, or returns nil when there are none.
func Issues(issues ...Issue) error {
	if len(issues) == 0 {
		return nil
	}
	return &ValidationError{Issues: issues}
}

func issuePath(path []any) []any { return append([]any{}, path...) }

// Custom is the issue a .refine() or ctx.addIssue() without a code produces.
func Custom(message string, path ...any) Issue {
	return Issue{Code: "custom", Message: message, Path: issuePath(path)}
}

// Required is the issue for a missing key; expected is the Zod type name ("string", "object", ...).
func Required(expected string, path ...any) Issue {
	return Issue{Code: "invalid_type", Expected: expected, Received: "undefined", Message: "Required", Path: issuePath(path)}
}

// InvalidType is the issue for a value of the wrong JSON type.
func InvalidType(expected, received string, path ...any) Issue {
	return Issue{
		Code: "invalid_type", Expected: expected, Received: received,
		Message: "Expected " + expected + ", received " + received, Path: issuePath(path),
	}
}

// InvalidString is a failed z.string() format check such as "uuid", "email" or "url".
func InvalidString(validation string, path ...any) Issue {
	return Issue{Code: "invalid_string", Validation: validation, Message: "Invalid " + validation, Path: issuePath(path)}
}

// InvalidEnum is the issue z.enum or z.nativeEnum produces for a value outside options.
func InvalidEnum(options []string, received string, path ...any) Issue {
	return Issue{
		Code: "invalid_enum_value", Received: received, Options: stringsToAny(options),
		Message: fmt.Sprintf("Invalid enum value. Expected %s, received '%s'", quoteOptions(options), received),
		Path:    issuePath(path),
	}
}

// InvalidDiscriminator is the issue z.discriminatedUnion produces for an unknown discriminator.
func InvalidDiscriminator(options []string, path ...any) Issue {
	return Issue{
		Code: "invalid_union_discriminator", Options: stringsToAny(options),
		Message: "Invalid discriminator value. Expected " + quoteOptions(options), Path: issuePath(path),
	}
}

// InvalidUnion is the issue z.union produces when no branch matches; branches holds each branch's issues.
func InvalidUnion(branches [][]Issue, path ...any) Issue {
	errs := make([]UnionError, 0, len(branches))
	for _, issues := range branches {
		errs = append(errs, UnionError{Issues: issues, Name: "ZodError"})
	}
	return Issue{Code: "invalid_union", UnionErrors: errs, Message: "Invalid input", Path: issuePath(path)}
}

// SizeKind is the Zod type a too_small or too_big issue reports.
type SizeKind string

const (
	SizeString SizeKind = "string"
	SizeArray  SizeKind = "array"
	SizeNumber SizeKind = "number"
)

// TooSmall is the issue .min(minimum) produces; an empty message gives Zod's default text.
func TooSmall(kind SizeKind, minimum int, message string, path ...any) Issue {
	if message == "" {
		switch kind {
		case SizeString:
			message = fmt.Sprintf("String must contain at least %d character(s)", minimum)
		case SizeArray:
			message = fmt.Sprintf("Array must contain at least %d element(s)", minimum)
		case SizeNumber:
			message = fmt.Sprintf("Number must be greater than or equal to %d", minimum)
		}
	}
	inclusive, exact := true, false
	return Issue{
		Code: "too_small", Minimum: minimum, Type: string(kind), Inclusive: &inclusive, Exact: &exact,
		Message: message, Path: issuePath(path),
	}
}

// TooBig is the issue .max(maximum) produces; an empty message gives Zod's default text.
func TooBig(kind SizeKind, maximum int, message string, path ...any) Issue {
	if message == "" {
		switch kind {
		case SizeString:
			message = fmt.Sprintf("String must contain at most %d character(s)", maximum)
		case SizeArray:
			message = fmt.Sprintf("Array must contain at most %d element(s)", maximum)
		case SizeNumber:
			message = fmt.Sprintf("Number must be less than or equal to %d", maximum)
		}
	}
	inclusive, exact := true, false
	return Issue{
		Code: "too_big", Maximum: maximum, Type: string(kind), Inclusive: &inclusive, Exact: &exact,
		Message: message, Path: issuePath(path),
	}
}

func stringsToAny(values []string) []any {
	out := make([]any, len(values))
	for i, v := range values {
		out[i] = v
	}
	return out
}

func quoteOptions(options []string) string {
	quoted := make([]string, len(options))
	for i, o := range options {
		quoted[i] = "'" + o + "'"
	}
	return strings.Join(quoted, " | ")
}
