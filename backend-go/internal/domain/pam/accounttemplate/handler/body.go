package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/errutil"
)

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// fields reads a JSON body once into its raw members, so a key sent as null can be told from a key left out.
type fields map[string]json.RawMessage

func (f fields) has(key string) bool { _, ok := f[key]; return ok }

func (f fields) null(key string) bool { return string(f[key]) == "null" }

type issues []errutil.Issue

func (i *issues) add(is ...errutil.Issue) { *i = append(*i, is...) }

func kind(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	switch {
	case s == "null":
		return "null"
	case strings.HasPrefix(s, "{"):
		return "object"
	case strings.HasPrefix(s, "["):
		return "array"
	case strings.HasPrefix(s, `"`):
		return "string"
	case s == "true" || s == "false":
		return "boolean"
	}
	return "number"
}

// name validates slugSchema({ field: "Name" }).
func (i *issues) name(f fields) string {
	var s string
	if kind(f["name"]) != "string" || json.Unmarshal(f["name"], &s) != nil {
		i.add(errutil.InvalidType("string", kind(f["name"]), "name"))
		return ""
	}
	s = strings.TrimSpace(s)
	switch {
	case s == "":
		i.add(errutil.Custom("Name field must be at least 1 lowercase character", "name"))
	case utf8.RuneCountInString(s) > 64:
		i.add(errutil.Custom("Name field must be at most 64 lowercase characters", "name"))
	case !slugPattern.MatchString(s):
		i.add(errutil.Custom("Name field can only contain lowercase letters, numbers, and hyphens", "name"))
	}
	return s
}

// description validates z.string().trim().max(256), nullable when the route allows it.
func (i *issues) description(f fields, nullable bool) *string {
	if nullable && f.null("description") {
		return nil
	}
	var s string
	if kind(f["description"]) != "string" || json.Unmarshal(f["description"], &s) != nil {
		i.add(errutil.InvalidType("string", kind(f["description"]), "description"))
		return nil
	}
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) > 256 {
		i.add(errutil.Custom("String must contain at most 256 character(s)", "description"))
	}
	return &s
}

func (i *issues) id(f fields, key string, nullable bool) *uuid.UUID {
	if nullable && f.null(key) {
		return nil
	}
	var s string
	if kind(f[key]) != "string" || json.Unmarshal(f[key], &s) != nil {
		i.add(errutil.InvalidType("string", kind(f[key]), key))
		return nil
	}
	id, err := uuid.Parse(s)
	if err != nil || len(s) != 36 {
		i.add(errutil.Custom("Invalid uuid", key))
		return nil
	}
	return &id
}

func (i *issues) object(f fields, key string) json.RawMessage {
	if k := kind(f[key]); k != "object" {
		i.add(errutil.InvalidType("object", k, key))
		return nil
	}
	return f[key]
}

func validateType(s, path string) error {
	if _, ok := accounttype.Parse(s); ok {
		return nil
	}
	return errutil.Invalid(fmt.Sprintf("Invalid enum value. Expected %s, received '%s'", quotedTypes(), s), path)
}

func quotedTypes() string {
	quoted := make([]string, len(accounttype.All))
	for i, t := range accounttype.All {
		quoted[i] = "'" + string(t) + "'"
	}
	return strings.Join(quoted, " | ")
}

// createBody is the create request; fields are read in UnmarshalJSON and checked in validate.
type createBody struct {
	raw                   fields
	name                  string
	description           *string
	accountType           accounttype.Type
	policies, settings    json.RawMessage
	gatewayID             *uuid.UUID
	gatewayPoolID         *uuid.UUID
	recordingConnectionID *uuid.UUID
}

func (b *createBody) UnmarshalJSON(data []byte) error { return json.Unmarshal(data, &b.raw) }

func (b *createBody) validate() error {
	var is issues
	f := b.raw
	if f == nil {
		return errutil.Issues(errutil.InvalidType("object", "null"))
	}
	if !f.has("name") {
		is.add(required("string", "name"))
	} else {
		b.name = is.name(f)
	}
	if f.has("description") {
		b.description = is.description(f, false)
	}
	switch {
	case !f.has("type"):
		is.add(required("nativeEnum", "type"))
	default:
		var s string
		if json.Unmarshal(f["type"], &s) != nil {
			is.add(errutil.InvalidType("string", kind(f["type"]), "type"))
		} else if err := validateType(s, "type"); err != nil {
			var ve *errutil.ValidationError
			if errors.As(err, &ve) {
				is.add(errutil.Custom(ve.Issues[0].Message, "type"))
			}
		} else {
			b.accountType = accounttype.Type(s)
		}
	}
	if f.has("policies") {
		b.policies = is.object(f, "policies")
	}
	if f.has("settings") {
		b.settings = is.object(f, "settings")
	}
	for key, dst := range map[string]**uuid.UUID{"gatewayId": &b.gatewayID, "gatewayPoolId": &b.gatewayPoolID, "recordingConnectionId": &b.recordingConnectionID} {
		if f.has(key) {
			*dst = is.id(f, key, false)
		}
	}
	if len(is) > 0 {
		return errutil.Issues(is...)
	}
	if b.settings != nil {
		return models.ValidateSettingsShape(b.settings)
	}
	return nil
}

type updateBody struct{ raw fields }

func (b *updateBody) UnmarshalJSON(data []byte) error { return json.Unmarshal(data, &b.raw) }

func (b *updateBody) change() (models.Change, error) {
	var c models.Change
	var is issues
	f := b.raw
	if f == nil {
		return c, errutil.Issues(errutil.InvalidType("object", "null"))
	}
	if f.has("name") {
		name := is.name(f)
		c.Name = &name
	}
	if f.has("description") {
		d := is.description(f, true)
		c.Description = &d
	}
	if f.has("policies") {
		c.Policies = is.object(f, "policies")
	}
	if f.has("settings") {
		c.Settings = is.object(f, "settings")
	}
	for key, dst := range map[string]***uuid.UUID{"gatewayId": &c.GatewayID, "gatewayPoolId": &c.GatewayPoolID, "recordingConnectionId": &c.RecordingConnectionID} {
		if f.has(key) {
			id := is.id(f, key, true)
			*dst = &id
		}
	}
	if len(is) > 0 {
		return c, errutil.Issues(is...)
	}
	if c.Settings != nil {
		return c, models.ValidateSettingsShape(c.Settings)
	}
	return c, nil
}

func required(expected, key string) errutil.Issue {
	return errutil.Issue{Code: "invalid_type", Expected: expected, Received: "undefined", Message: "Required", Path: []any{key}}
}
