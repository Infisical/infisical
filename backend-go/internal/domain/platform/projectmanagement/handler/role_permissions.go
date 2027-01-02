package handler

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf16"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type roleBody struct {
	Slug        *string         `json:"slug,omitempty"`
	Name        *string         `json:"name,omitempty"`
	Description json.RawMessage `json:"description,omitempty"`
	Permissions json.RawMessage `json:"permissions,omitempty"`
}

func (b roleBody) changes(creating, legacy bool) (ac.RoleChanges, error) {
	changes := ac.RoleChanges{Slug: b.Slug, Name: b.Name}
	if creating {
		for _, f := range []struct {
			name    string
			missing bool
		}{
			{"slug", b.Slug == nil}, {"name", b.Name == nil}, {"permissions", b.Permissions == nil},
		} {
			if f.missing {
				return changes, roleIssue("invalid_type", "Required", f.name)
			}
		}
	}
	if err := validateSlug(b.Slug, 1, "slug", "Slug"); err != nil {
		return changes, err
	}
	if b.Slug != nil && service.IsBuiltInRoleSlug(*b.Slug) {
		return changes, errutil.Invalid("Please choose a different slug, the slug you have entered is reserved", "slug")
	}
	if creating && *b.Name == "" {
		return changes, roleIssue("too_small", "String must contain at least 1 character(s)", "name")
	}
	if err := trimField(b.Name, 255, "name", "String must contain at most 255 character(s)"); err != nil {
		return changes, err
	}
	if b.Description != nil {
		if err := json.Unmarshal(b.Description, &changes.Description); err != nil {
			return changes, roleIssue("invalid_type", "Expected string", "description")
		}
		changes.ClearDescription = changes.Description == nil
		if err := trimField(changes.Description, 255, "description", "String must contain at most 255 character(s)"); err != nil {
			return changes, err
		}
	}
	if b.Permissions != nil {
		rules, err := parseRolePermissions(b.Permissions, legacy)
		if err != nil {
			return changes, err
		}
		changes.Rules = rules
	}
	return changes, nil
}

func roleIssue(code, message string, path ...any) error {
	return &errutil.ValidationError{Issues: []errutil.Issue{{Code: code, Message: message, Path: path}}}
}

//go:embed role_permission_schema.json
var rolePermissionSchemaJSON []byte

type permissionField struct {
	Type                           string
	Enum                           []string
	AnyOf                          []permissionField
	Properties                     map[string]permissionField
	Required                       []string
	Items                          *permissionField
	MinItems, MinLength, MaxLength int
}

var permissionFields = func() map[string]map[string]map[string]permissionField {
	var schema map[string]map[string]map[string]permissionField
	if err := json.Unmarshal(rolePermissionSchemaJSON, &schema); err != nil {
		panic(err)
	}
	return schema
}()

func (s *permissionField) parse(value any, path []any) (any, error) {
	if len(s.AnyOf) != 0 {
		for i := range s.AnyOf {
			if v, err := s.AnyOf[i].parse(value, path); err == nil {
				return v, nil
			}
		}
		return nil, roleIssue("invalid_union", "Invalid input", path...)
	}
	switch s.Type {
	case "string":
		v, ok := value.(string)
		if !ok {
			return nil, roleIssue("invalid_type", "Expected string", path...)
		}
		if len(s.Enum) != 0 && !slices.Contains(s.Enum, v) {
			return nil, roleIssue("invalid_enum_value", "Invalid enum value", path...)
		}
		n := len(utf16.Encode([]rune(v)))
		if n < s.MinLength || (s.MaxLength != 0 && n > s.MaxLength) {
			return nil, errutil.Invalid("Invalid string length", path...)
		}
	case "boolean":
		if _, ok := value.(bool); !ok {
			return nil, roleIssue("invalid_type", "Expected boolean", path...)
		}
	case "number", "integer":
		if _, ok := value.(float64); !ok {
			return nil, roleIssue("invalid_type", "Expected number", path...)
		}
	case "array":
		v, ok := value.([]any)
		if !ok {
			return nil, roleIssue("invalid_type", "Expected array", path...)
		}
		if len(v) < s.MinItems {
			return nil, roleIssue("too_small", "Array must contain at least 1 element(s)", path...)
		}
		if s.Items != nil {
			for i := range v {
				item, err := s.Items.parse(v[i], append(path, i))
				if err != nil {
					return nil, err
				}
				v[i] = item
			}
		}
	case "object":
		v, ok := value.(map[string]any)
		if !ok {
			return nil, roleIssue("invalid_type", "Expected object", path...)
		}
		if s.Properties == nil {
			return v, nil
		}
		out := make(map[string]any, len(v))
		for _, key := range s.Required {
			if _, ok := v[key]; !ok {
				return nil, roleIssue("invalid_type", "Required", append(path, key)...)
			}
		}
		for key, x := range v {
			field, ok := s.Properties[key]
			if !ok {
				continue
			}
			item, err := field.parse(x, append(path, key))
			if err != nil {
				return nil, err
			}
			if key == "$glob" {
				if pattern, ok := item.(string); ok && casl.GlobMatcher(pattern) == nil {
					return nil, errutil.Invalid("Invalid glob pattern", append(path, key)...)
				}
			}
			out[key] = item
		}
		return out, nil
	}
	return value, nil
}

func parseRolePermissions(raw json.RawMessage, legacy bool) ([]casl.Rule, error) {
	var items []map[string]any
	if err := json.Unmarshal(raw, &items); err != nil || items == nil {
		return nil, roleIssue("invalid_type", "Expected array", "permissions")
	}
	if len(items) > 500 {
		return nil, roleIssue("too_big", "Array must contain at most 500 element(s)", "permissions")
	}
	schema := permissionFields["modern"]
	if legacy {
		schema = permissionFields["legacy"]
	}
	rules := make([]casl.Rule, 0, len(items))
	for i, item := range items {
		path := []any{"permissions", i}
		if item == nil {
			return nil, roleIssue("invalid_type", "Expected object", path...)
		}
		subject, isString := item["subject"].(string)
		fields, knownSubject := schema[subject]
		if !isString || !knownSubject {
			return nil, roleIssue("invalid_union_discriminator", "Invalid discriminator value", append(path, "subject")...)
		}
		rule := casl.Rule{Subject: casl.StringList{subject}}
		for _, key := range []string{"action", "inverted", "conditions"} {
			v, present := item[key]
			field, known := fields[key]
			if !known || (!present && key != "action") {
				continue
			}
			if !present {
				return nil, roleIssue("invalid_type", "Required", append(path, key)...)
			}
			v, err := field.parse(v, append(path, key))
			if err != nil {
				return nil, err
			}
			switch key {
			case "action":
				switch a := v.(type) {
				case string:
					rule.Action = casl.StringList{a}
				case []any:
					for _, action := range a {
						s, ok := action.(string)
						if !ok {
							return nil, roleIssue("invalid_type", "Expected string", append(path, key)...)
						}
						rule.Action = append(rule.Action, s)
					}
				}
			case "inverted":
				if inverted, ok := v.(bool); ok {
					rule.Inverted = inverted
				}
			case "conditions":
				if conditions, ok := v.(map[string]any); ok {
					rule.Conditions = conditions
				}
				if condition, ok := rule.Conditions["secretPath"]; ok {
					if err := validateRoleSecretPath(condition, append(path, "conditions", "secretPath")); err != nil {
						return nil, err
					}
					rule.Conditions["secretPath"] = casl.CanonicalizeSecretPathCondition(condition)
				}
			}
		}
		if !legacy {
			if err := validateRoleCombination(&rule); err != nil {
				return nil, err
			}
		}
		rules = append(rules, rule)
	}
	if legacy {
		return backfillRoleRules(rules), nil
	}
	return rules, nil
}

func validateRoleSecretPath(condition any, path []any) error {
	const message = "Invalid Secret Path; it must start with a '/'"
	if raw, ok := condition.(string); ok && !strings.HasPrefix(raw, "/") {
		return errutil.Invalid(message, path...)
	}
	if operators, ok := condition.(map[string]any); ok {
		for _, key := range []string{casl.OpEq, casl.OpNe} {
			if raw, ok := operators[key].(string); ok && !strings.HasPrefix(raw, "/") {
				return errutil.Invalid(message, append(path, key)...)
			}
		}
		if paths, ok := operators[casl.OpIn].([]any); ok {
			for _, p := range paths {
				if raw, ok := p.(string); ok && !strings.HasPrefix(raw, "/") {
					return errutil.Invalid(message, append(path, casl.OpIn)...)
				}
			}
		}
	}
	return nil
}

func validateRoleCombination(rule *casl.Rule) error {
	subject := rule.Subject[0]
	has := func(action string) bool { return slices.Contains(rule.Action, action) }
	selection := func(first, second string, a, b bool) string {
		if a && b {
			return "both " + first + " and " + second
		}
		if a {
			return first
		}
		return second
	}
	switch subject {
	case "secrets":
		if a, b := has("readValue"), has("describeSecret"); has("read") && (a || b) {
			return errutil.BadRequest("You have selected Read, and %s. You cannot select Read Value or Describe Secret if you have selected Read. The Read permission is a legacy action which has been replaced by Describe Secret and Read Value.", selection("Read Value", "Describe Secret", a, b))
		}
	case "member", "identity":
		if a, b := has("assign-role"), has("assign-additional-privileges"); has("grant-privileges") && (a || b) {
			return errutil.BadRequest("You have selected Grant Privileges, and %s. You cannot select Assign Role or Assign Additional Privileges if you have selected Grant Privileges. The Grant Privileges permission is a legacy action which has been replaced by Assign Role and Assign Additional Privileges.", selection("Assign Role", "Assign Additional Privileges", a, b))
		}
	case "groups":
		if has("grant-privileges") && has("assign-role") {
			return errutil.BadRequest("You have selected Grant Privileges and Assign Role. You cannot select Assign Role if you have selected Grant Privileges. The Grant Privileges permission is a legacy action which has been replaced by Assign Role.")
		}
	}
	for _, action := range rule.Action {
		fields, constrained := allowedRoleConditions(subject, action)
		if !constrained {
			continue
		}
		for key := range rule.Conditions {
			if !slices.Contains(fields, key) {
				return errutil.BadRequest("Condition %q is not allowed for action %q on subject %q", key, action, subject)
			}
		}
	}
	return nil
}

func allowedRoleConditions(subject, action string) ([]string, bool) {
	var holder string
	switch subject {
	case "member":
		holder = "userEmail"
	case "identity":
		holder = "identityId"
	case "groups":
		return []string{"groupName", "assignableRole"}, action == "grant-privileges" || action == "assign-role"
	default:
		return nil, false
	}
	switch action {
	case "grant-privileges":
		return []string{holder, "assignableRole", "assignableSubject", "assignableAction"}, true
	case "assign-role":
		return []string{holder, "assignableRole"}, true
	case "assign-additional-privileges":
		return []string{holder, "assignableSubject", "assignableAction"}, true
	case "assume-privileges":
		return []string{holder}, true
	}
	if subject == "identity" {
		switch action {
		case "create":
			return nil, true
		case "read", "edit", "delete", "revoke-auth", "edit-auth", "create-token", "get-token", "delete-token":
			return []string{holder}, true
		}
	}
	return nil, false
}

func backfillRoleRules(rules []casl.Rule) []casl.Rule {
	var imports, secrets, dynamic, folders []casl.Rule
	hasFolder := slices.ContainsFunc(rules, func(r casl.Rule) bool { return r.Subject[0] == "secret-folders" })
	for _, rule := range rules {
		if rule.Subject[0] != "secrets" {
			continue
		}
		copyRule := func(subject string, actions casl.StringList) casl.Rule {
			return casl.Rule{Subject: casl.StringList{subject}, Action: actions, Conditions: rule.Conditions, Inverted: rule.Inverted}
		}
		imports = append(imports, copyRule("secret-imports", rule.Action))
		secretActions := slices.Clone(rule.Action)
		if slices.Contains(secretActions, "read") {
			secretActions = append(secretActions, "readValue")
		}
		secrets = append(secrets, copyRule("secrets", secretActions))
		var folderActions, dynamicActions casl.StringList
		for _, action := range rule.Action {
			if action != "read" {
				folderActions = append(folderActions, action)
			}
			dynamicActions = append(dynamicActions, fmt.Sprintf("%s-root-credential", strings.ToLower(action)))
		}
		if slices.Contains(rule.Action, "edit") {
			dynamicActions = append(dynamicActions, "lease")
		}
		dynamic = append(dynamic, copyRule("dynamic-secrets", dynamicActions))
		if !hasFolder && len(folderActions) != 0 {
			folders = append(folders, copyRule("secret-folders", folderActions))
		}
	}
	return slices.Concat(rules, imports, secrets, dynamic, folders)
}
