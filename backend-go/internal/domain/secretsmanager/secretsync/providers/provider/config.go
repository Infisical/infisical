package provider

import (
	"encoding/json"
	"fmt"
	"slices"

	"github.com/infisical/api/internal/platform/errutil"
)

// ConfigReader reads a destinationConfig object field by field, collecting the Zod-shaped issues
// the TS schema would report. Call Err once every field is read.
type ConfigReader struct {
	fields map[string]json.RawMessage
	issues []errutil.Issue
	bad    bool
}

const configRoot = "destinationConfig"

func NewConfigReader(raw json.RawMessage) *ConfigReader {
	r := &ConfigReader{}
	if err := json.Unmarshal(raw, &r.fields); err != nil || r.fields == nil {
		r.bad = true
		r.issues = append(r.issues, errutil.Required("object", configRoot))
	}
	return r
}

func (r *ConfigReader) add(issue errutil.Issue) { r.issues = append(r.issues, issue) }

func (r *ConfigReader) raw(name string) (json.RawMessage, bool) {
	v, ok := r.fields[name]
	if !ok || string(v) == "null" {
		return nil, false
	}
	return v, true
}

func jsonType(v json.RawMessage) string {
	if len(v) == 0 {
		return "undefined"
	}
	switch v[0] {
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

func (r *ConfigReader) str(name string) (string, bool, bool) {
	v, ok := r.raw(name)
	if !ok {
		return "", false, true
	}
	var s string
	if err := json.Unmarshal(v, &s); err != nil {
		r.add(errutil.InvalidType("string", jsonType(v), configRoot, name))
		return "", true, false
	}
	return s, true, true
}

// String reads a required string; minMessage is the .min(1, ...) message, empty when there is no minimum.
func (r *ConfigReader) String(name, minMessage string) string {
	s, present, ok := r.str(name)
	switch {
	case !ok || r.bad:
	case !present:
		r.add(errutil.Required("string", configRoot, name))
	case minMessage != "" && s == "":
		r.add(errutil.TooSmall(errutil.SizeString, 1, minMessage, configRoot, name))
	}
	return s
}

// OptionalString reads an optional string, returning def when absent.
func (r *ConfigReader) OptionalString(name, def string) string {
	s, present, _ := r.str(name)
	if !present {
		return def
	}
	return s
}

// Bool reads an optional boolean, returning def when absent.
func (r *ConfigReader) Bool(name string, def bool) bool {
	v, ok := r.raw(name)
	if !ok {
		return def
	}
	var b bool
	if err := json.Unmarshal(v, &b); err != nil {
		r.add(errutil.InvalidType("boolean", jsonType(v), configRoot, name))
	}
	return b
}

// Enum reads a string that must be one of options; def is used when absent, and an empty def makes it required.
func (r *ConfigReader) Enum(name string, options []string, def string) string {
	s, present, ok := r.str(name)
	if !ok {
		return ""
	}
	if !present {
		if def == "" && !r.bad {
			r.add(errutil.Required("string", configRoot, name))
		}
		return def
	}
	for _, o := range options {
		if o == s {
			return s
		}
	}
	r.add(errutil.InvalidEnum(options, s, configRoot, name))
	return s
}

// Discriminator reads the field a z.discriminatedUnion switches on.
func (r *ConfigReader) Discriminator(name string, options []string) (string, bool) {
	s, _, _ := r.str(name)
	for _, o := range options {
		if o == s {
			return s, true
		}
	}
	if !r.bad {
		r.issues = []errutil.Issue{errutil.InvalidDiscriminator(options, configRoot, name)}
	}
	return "", false
}

// Custom adds a refinement issue at the field.
func (r *ConfigReader) Custom(message string, path ...any) {
	r.add(errutil.Custom(message, append([]any{configRoot}, path...)...))
}

// Decode unmarshals a field into out, reporting a type issue when it does not fit.
func (r *ConfigReader) Decode(name, expected string, out any) bool {
	v, ok := r.raw(name)
	if !ok {
		return false
	}
	if err := json.Unmarshal(v, out); err != nil {
		r.add(errutil.InvalidType(expected, jsonType(v), configRoot, name))
		return false
	}
	return true
}

// Err returns the collected issues as a validation error, or nil.
func (r *ConfigReader) Err() error {
	if len(r.issues) == 0 {
		return nil
	}
	return errutil.Issues(r.issues...)
}

// Result marshals the parsed config when there were no issues.
func (r *ConfigReader) Result(parsed any) (json.RawMessage, error) {
	if err := r.Err(); err != nil {
		return nil, err
	}
	out, err := json.Marshal(parsed)
	if err != nil {
		return nil, fmt.Errorf("encode destination config: %w", err)
	}
	return out, nil
}

// EnumList reads an optional array whose items must each be one of options; present reports whether
// the field was sent.
func (r *ConfigReader) EnumList(name string, options []string) (list []string, present bool) {
	v, ok := r.raw(name)
	if !ok {
		return nil, false
	}
	var items []json.RawMessage
	if err := json.Unmarshal(v, &items); err != nil {
		r.add(errutil.InvalidType("array", jsonType(v), configRoot, name))
		return nil, true
	}
	list = make([]string, 0, len(items))
	for i, item := range items {
		var s string
		if err := json.Unmarshal(item, &s); err != nil {
			r.add(errutil.InvalidType("string", jsonType(item), configRoot, name, i))
			continue
		}
		if !slices.Contains(options, s) {
			r.add(errutil.InvalidEnum(options, s, configRoot, name, i))
		}
		list = append(list, s)
	}
	return list, true
}

// CheckOptionalBoolOption rejects a sync option that is present but not a boolean, the way
// `z.boolean().optional()` does inside syncOptions.
func CheckOptionalBoolOption(raw json.RawMessage, name string) error {
	var options map[string]json.RawMessage
	if err := json.Unmarshal(raw, &options); err != nil {
		return nil
	}
	v, ok := options[name]
	if !ok || jsonType(v) == "boolean" {
		return nil
	}
	return errutil.Issues(errutil.InvalidType("boolean", jsonType(v), "syncOptions", name))
}
