// Package credschema checks the credentials object of an app connection request the way the
// provider's Zod schema does in the TypeScript backend, so a refused request gets the same issues
// (code, message, path) clients already read. It covers what credential schemas use: strings,
// numbers, booleans and enums with the usual length, URL and pattern rules. Anything else is a
// Check function on the field or a Refine function on the object.
package credschema

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// Kind is the JSON type a field accepts.
type Kind int

const (
	String Kind = iota
	Number
	Bool
	// Any keeps the value as sent (nested objects and arrays the provider reads itself).
	Any
)

// Field is one key of a credentials object.
type Field struct {
	Name string
	Kind Kind
	// Optional lets the key be absent; Nullable lets it be null. Default fills an absent key.
	Optional bool
	Nullable bool
	Default  any

	// String rules. Trim runs first, as z.string().trim() does.
	Trim    bool
	Min     int
	MinMsg  string
	Max     int
	MaxMsg  string
	URL     bool
	URLMsg  string
	Pattern *regexp.Regexp
	// PatternMsg is the message of a failed Pattern.
	PatternMsg string
	// Enum lists the only values a string may take.
	Enum []string

	// Number rules.
	Int       bool
	NumberMin *float64
	NumberMax *float64

	// Check returns the message of a custom rule the value breaks, or "".
	Check func(value any) string
}

// Object is a credentials schema. Keys it does not list are dropped, as z.object() strips them.
type Object struct {
	Fields []Field
	// Refine runs when every field passed, for rules across fields. Issue paths are relative to the object.
	Refine func(values map[string]any) []errutil.Issue
}

// Parse checks raw against the schema and returns the cleaned object (trimmed strings, defaults
// filled, unknown keys dropped). path is where the object sits in the request body.
func (o Object) Parse(raw json.RawMessage, path ...any) (map[string]any, []errutil.Issue) {
	if isAbsent(raw) {
		return nil, []errutil.Issue{{Code: "invalid_type", Message: "Required", Path: path}}
	}
	var input map[string]json.RawMessage
	if err := json.Unmarshal(raw, &input); err != nil || input == nil {
		return nil, []errutil.Issue{{Code: "invalid_type", Message: "Expected object, received " + jsonType(raw), Path: path}}
	}
	values := make(map[string]any, len(o.Fields))
	var issues []errutil.Issue
	for i := range o.Fields {
		field := &o.Fields[i]
		fieldPath := append(slices.Clone(path), field.Name)
		value, present, fieldIssues := field.parse(input[field.Name], fieldPath)
		issues = append(issues, fieldIssues...)
		if present {
			values[field.Name] = value
		}
	}
	if len(issues) > 0 {
		return nil, issues
	}
	if o.Refine != nil {
		for _, issue := range o.Refine(values) {
			issue.Path = append(slices.Clone(path), issue.Path...)
			issues = append(issues, issue)
		}
		if len(issues) > 0 {
			return nil, issues
		}
	}
	return values, nil
}

func isAbsent(raw json.RawMessage) bool { return len(bytes.TrimSpace(raw)) == 0 }

func jsonType(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return "undefined"
	}
	switch trimmed[0] {
	case '"':
		return "string"
	case '{':
		return "object"
	case '[':
		return "array"
	case 't', 'f':
		return "boolean"
	case 'n':
		return "null"
	default:
		return "number"
	}
}

func (f *Field) typeName() string {
	switch f.Kind {
	case String:
		return "string"
	case Number:
		return "number"
	case Bool:
		return "boolean"
	default:
		return "object"
	}
}

func (f *Field) parse(raw json.RawMessage, path []any) (value any, present bool, issues []errutil.Issue) {
	issue := func(code, message string) []errutil.Issue {
		return []errutil.Issue{{Code: code, Message: message, Path: path}}
	}
	received := jsonType(raw)
	switch {
	case received == "undefined":
		if f.Default != nil {
			return f.Default, true, nil
		}
		if f.Optional {
			return nil, false, nil
		}
		return nil, false, issue("invalid_type", "Required")
	case received == "null":
		if f.Nullable {
			return nil, true, nil
		}
		if f.Kind == Any {
			return nil, true, nil
		}
		return nil, false, issue("invalid_type", "Expected "+f.typeName()+", received null")
	}

	switch f.Kind {
	case String:
		if received != "string" {
			return nil, false, issue("invalid_type", "Expected string, received "+received)
		}
		var text string
		if err := json.Unmarshal(raw, &text); err != nil {
			return nil, false, issue("invalid_type", "Expected string, received "+received)
		}
		return f.parseString(text, path)
	case Number:
		if received != "number" {
			return nil, false, issue("invalid_type", "Expected number, received "+received)
		}
		var number float64
		if err := json.Unmarshal(raw, &number); err != nil {
			return nil, false, issue("invalid_type", "Expected number, received "+received)
		}
		return f.parseNumber(number, path)
	case Bool:
		if received != "boolean" {
			return nil, false, issue("invalid_type", "Expected boolean, received "+received)
		}
		value = bytes.TrimSpace(raw)[0] == 't'
	default:
		if err := json.Unmarshal(raw, &value); err != nil {
			return nil, false, issue("custom", "Invalid input")
		}
	}
	if f.Check != nil {
		if message := f.Check(value); message != "" {
			return nil, false, issue("custom", message)
		}
	}
	return value, true, nil
}

func (f *Field) parseString(text string, path []any) (any, bool, []errutil.Issue) {
	if f.Trim {
		text = strings.TrimSpace(text)
	}
	var issues []errutil.Issue
	add := func(code, message string) {
		issues = append(issues, errutil.Issue{Code: code, Message: message, Path: path})
	}
	length := len([]rune(text))
	if len(f.Enum) > 0 && !slices.Contains(f.Enum, text) {
		add("invalid_enum_value", fmt.Sprintf("Invalid enum value. Expected %s, received '%s'", quotedList(f.Enum), text))
		return nil, false, issues
	}
	if f.Min > 0 && length < f.Min {
		message := f.MinMsg
		if message == "" {
			message = fmt.Sprintf("String must contain at least %d character(s)", f.Min)
		}
		add("too_small", message)
	}
	if f.Max > 0 && length > f.Max {
		message := f.MaxMsg
		if message == "" {
			message = fmt.Sprintf("String must contain at most %d character(s)", f.Max)
		}
		add("too_big", message)
	}
	if f.URL && !isURL(text) {
		message := f.URLMsg
		if message == "" {
			message = "Invalid url"
		}
		add("invalid_string", message)
	}
	if f.Pattern != nil && !f.Pattern.MatchString(text) {
		message := f.PatternMsg
		if message == "" {
			message = "Invalid"
		}
		add("invalid_string", message)
	}
	if len(issues) == 0 && f.Check != nil {
		if message := f.Check(text); message != "" {
			add("custom", message)
		}
	}
	if len(issues) > 0 {
		return nil, false, issues
	}
	return text, true, nil
}

func (f *Field) parseNumber(number float64, path []any) (any, bool, []errutil.Issue) {
	var issues []errutil.Issue
	add := func(code, message string) {
		issues = append(issues, errutil.Issue{Code: code, Message: message, Path: path})
	}
	if f.Int && number != math.Trunc(number) {
		add("invalid_type", "Expected integer, received float")
	}
	if f.NumberMin != nil && number < *f.NumberMin {
		add("too_small", fmt.Sprintf("Number must be greater than or equal to %v", *f.NumberMin))
	}
	if f.NumberMax != nil && number > *f.NumberMax {
		add("too_big", fmt.Sprintf("Number must be less than or equal to %v", *f.NumberMax))
	}
	if len(issues) == 0 && f.Check != nil {
		if message := f.Check(number); message != "" {
			add("custom", message)
		}
	}
	if len(issues) > 0 {
		return nil, false, issues
	}
	return number, true, nil
}

// isURL accepts what the WHATWG URL parser behind z.string().url() accepts for the inputs
// credentials carry: an absolute URL with a scheme, and a host when the scheme is hierarchical.
func isURL(text string) bool {
	parsed, err := url.Parse(text)
	if err != nil || parsed.Scheme == "" {
		return false
	}
	if parsed.Opaque != "" {
		return true
	}
	return parsed.Host != "" || parsed.Scheme == "file"
}

func quotedList(values []string) string {
	quoted := make([]string, len(values))
	for i, value := range values {
		quoted[i] = "'" + value + "'"
	}
	return strings.Join(quoted, " | ")
}

// Float is a helper for NumberMin and NumberMax.
func Float(v float64) *float64 { return &v }

// Required is the usual "trimmed string with at least one character" credential field.
func Required(name, message string) Field {
	return Field{Name: name, Kind: String, Trim: true, Min: 1, MinMsg: message}
}
