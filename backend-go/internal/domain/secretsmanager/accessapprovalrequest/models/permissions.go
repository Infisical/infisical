package models

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/picomatch"
)

const maxRequestedPathLength = 512

// requestableActions are exactly the subjects and actions the Request Access form can submit. Access requests
// ask for elevated access, so any other subject (members, roles, KMS) is refused.
var requestableActions = map[string][]string{
	"secrets":         {"read", "describeSecret", "readValue", "create", "edit", "delete"},
	"secret-folders":  {"read", "create", "edit", "delete"},
	"secret-imports":  {"read", "create", "edit", "delete"},
	"dynamic-secrets": {"read-root-credential", "create-root-credential", "edit-root-credential", "delete-root-credential", "lease"},
	"secret-rotation": {"read", "read-generated-credentials", "create", "edit", "delete", "rotate-secrets"},
	"honey-tokens":    {"read", "read-credentials", "create", "edit", "reset", "revoke"},
}

// slugChars are the characters the npm slugify package keeps unchanged with lowercase on.
var slugChars = regexp.MustCompile(`^[a-z0-9$*_+~.()'"!:@-]+$`)

// handlebarsExpression matches a template expression, which TS refuses in requested permissions.
var handlebarsExpression = regexp.MustCompile(`\{\{`)

// VerifyRequestedPermissions checks packed CASL rules a user asks for and returns the one environment and
// secret path they all target.
func VerifyRequestedPermissions(permissions json.RawMessage) (*Scope, error) {
	if handlebarsExpression.Match(permissions) {
		return nil, errutil.BadRequest("Requested permissions contain a malformed template expression")
	}
	rules, err := casl.UnpackRules(permissions)
	if err != nil || len(rules) == 0 {
		return nil, errutil.BadRequest("No permission provided")
	}
	var scope *Scope
	for _, rule := range rules {
		ruleScope, err := verifyRule(rule)
		if err != nil {
			return nil, err
		}
		if scope == nil {
			scope = ruleScope
		} else if *scope != *ruleScope {
			return nil, errutil.BadRequest("All permission rules must target the same environment and secret path")
		}
	}
	return scope, nil
}

func verifyRule(rule casl.Rule) (*Scope, error) {
	if len(rule.Subject) != 1 {
		return nil, errutil.BadRequest("Each permission rule in an access request must target exactly one resource type")
	}
	subject := rule.Subject[0]
	notAllowed := errutil.BadRequest("The requested permission for resource %q is not allowed. Access requests may only target Secrets, "+
		"Secret Folders, Dynamic Secrets, Secret Rotation, Secret Imports, or Honey Tokens, using the actions and "+
		`"environment"/"secretPath" conditions available in the Request Access form.`, subject)
	allowed, ok := requestableActions[subject]
	if !ok || rule.Inverted || len(rule.Fields) != 0 || rule.Reason != "" || len(rule.Action) == 0 {
		return nil, notAllowed
	}
	for _, action := range rule.Action {
		if !slices.Contains(allowed, action) {
			return nil, notAllowed
		}
	}
	scope, ok := readConditions(rule.Conditions)
	if !ok {
		return nil, notAllowed
	}
	return scope, nil
}

func readConditions(conditions map[string]any) (*Scope, bool) {
	if len(conditions) != 2 {
		return nil, false
	}
	env, ok := conditions["environment"].(string)
	if !ok || env == "" || len(env) > 64 || !slugChars.MatchString(env) {
		return nil, false
	}
	path, ok := conditions["secretPath"].(map[string]any)
	if !ok || len(path) != 1 {
		return nil, false
	}
	glob, ok := path["$glob"].(string)
	if !ok || glob == "" || len(glob) > maxRequestedPathLength || !picomatch.Validate(glob) {
		return nil, false
	}
	return &Scope{EnvSlug: env, SecretPath: glob}, true
}

// IsRequestableSecretPath refuses paths the folder lookup would read more broadly than written, such as "/a//b".
func IsRequestableSecretPath(path string) bool {
	if path == "/" {
		return true
	}
	if !strings.HasPrefix(path, "/") {
		return false
	}
	for _, segment := range strings.Split(path[1:], "/") {
		if segment == "" || segment != strings.TrimSpace(segment) || segment == "." || segment == ".." {
			return false
		}
	}
	return true
}

// SameAccessCriteria compares permission sets on their canonical JSON, since jsonb does not keep key order.
func SameAccessCriteria(data *Data, permissions json.RawMessage, isTemporary bool) bool {
	if data == nil || data.IsTemporary != isTemporary {
		return false
	}
	stored, ok := canonicalJSON(data.Permissions)
	requested, okRequested := canonicalJSON(permissions)
	return ok && okRequested && stored == requested
}

// canonicalJSON re-encodes a value; encoding/json writes object keys sorted.
func canonicalJSON(raw json.RawMessage) (string, bool) {
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return "", false
	}
	out, err := json.Marshal(v)
	return string(out), err == nil
}
