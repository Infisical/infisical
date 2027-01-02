package handler

import (
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

var (
	orgActions          = []string{"read", "create", "edit", "delete"}
	auditLogActions     = []string{"read", "edit"}
	appConnectionFields = []string{"read", "create", "edit", "delete", "connect", "rotate-credentials"}
)

// roleRuleActions is what each subject of a custom org role may allow, as the org permission schema
// lists it. Only app-connections rules keep conditions and `inverted`; other keys are dropped.
var roleRuleActions = map[string][]string{
	"workspace":                      {"create"},
	"project":                        {"create", "request-access"},
	"role":                           orgActions,
	"sub-organization":               {"create", "edit", "delete", "direct-access", "link-group", "link-identity"},
	"member":                         {"read", "create", "edit", "delete", "grant-privileges"},
	"settings":                       orgActions,
	"incident-contact":               orgActions,
	"sso":                            {"read", "create", "edit", "delete", "bypass-sso-enforcement"},
	"scim":                           orgActions,
	"github-org-sync":                orgActions,
	"github-org-sync-manual":         orgActions,
	"ldap":                           orgActions,
	"groups":                         {"read", "create", "edit", "delete", "grant-privileges", "add-identities", "add-members", "remove-members", "remove-identities"},
	"secret-scanning":                orgActions,
	"billing":                        {"read", "manage-billing"},
	"identity":                       {"read", "create", "edit", "delete", "grant-privileges", "revoke-auth", "edit-auth", "create-token", "get-token", "delete-token"},
	"kms":                            orgActions,
	"audit-logs":                     auditLogActions,
	"audit-log-streams":              auditLogActions,
	"project-templates":              orgActions,
	"app-connections":                appConnectionFields,
	"organization-admin-console":     {"access-all-projects"},
	"secret-share":                   {"manage-settings"},
	"kmip":                           {"proxy"},
	"machine-identity-auth-template": {"list-templates", "edit-templates", "create-templates", "delete-templates", "unlink-templates", "attach-templates"},
	"gateway":                        {"create-gateways", "list-gateways", "edit-gateways", "delete-gateways", "attach-gateways", "revoke-gateway-access"},
	"gateway-pool":                   {"create-gateway-pools", "list-gateway-pools", "edit-gateway-pools", "delete-gateway-pools", "attach-gateway-pools"},
	"relay":                          {"create-relays", "list-relays", "edit-relays", "delete-relays", "revoke-relay-access"},
	"kmip-server":                    {"create-kmip-servers", "list-kmip-servers", "edit-kmip-servers", "delete-kmip-servers", "revoke-kmip-server-access"},
	"email-domains":                  {"read", "create", "verify-domain", "delete"},
	"certificate-manager":            {"read", "manage-instance", "manage-settings"},
	"honey-tokens":                   {"setup"},
	"oauth-clients":                  orgActions,
	"secrets-management-insights":    {"read", "generate-report", "delete-report", "search-all-secret-values"},
}

var connectionIDOperators = []string{"$eq", "$ne", "$in"}

type roleRuleInput struct {
	Subject    json.RawMessage `json:"subject"`
	Action     json.RawMessage `json:"action"`
	Conditions json.RawMessage `json:"conditions"`
	Inverted   json.RawMessage `json:"inverted"`
}

// parseRoleRules validates rules against the org permission schema and returns them as stored,
// every action a list.
func parseRoleRules(raw []roleRuleInput) ([]casl.Rule, error) {
	if len(raw) > 500 {
		return nil, errutil.Invalid("Array must contain at most 500 element(s)", "permissions")
	}
	rules := make([]casl.Rule, 0, len(raw))
	for i, input := range raw {
		rule, err := parseRoleRule(input, i)
		if err != nil {
			return nil, err
		}
		rules = append(rules, rule)
	}
	return rules, nil
}

func subjectsList() string {
	subjects := make([]string, 0, len(roleRuleActions))
	for subject := range roleRuleActions {
		subjects = append(subjects, "'"+subject+"'")
	}
	sort.Strings(subjects)
	return strings.Join(subjects, " | ")
}

func parseRoleRule(input roleRuleInput, i int) (casl.Rule, error) {
	var subject string
	if err := json.Unmarshal(input.Subject, &subject); err != nil || roleRuleActions[subject] == nil {
		return casl.Rule{}, errutil.Invalid("Invalid discriminator value. Expected "+subjectsList(), "permissions", i, "subject")
	}
	allowed := roleRuleActions[subject]
	var actions []string
	var single string
	if err := json.Unmarshal(input.Action, &single); err == nil {
		actions = []string{single}
	} else if err := json.Unmarshal(input.Action, &actions); err != nil || len(actions) == 0 {
		return casl.Rule{}, errutil.Invalid("Invalid input", "permissions", i, "action")
	}
	for _, action := range actions {
		if !slices.Contains(allowed, action) {
			return casl.Rule{}, errutil.Invalid(fmt.Sprintf("Invalid enum value. Expected '%s', received '%s'", strings.Join(allowed, "' | '"), action), "permissions", i, "action")
		}
	}
	rule := casl.Rule{Subject: casl.StringList{subject}, Action: casl.StringList(actions), ActionIsList: true}
	if subject != "app-connections" {
		return rule, nil
	}
	if len(input.Inverted) > 0 && string(input.Inverted) != "null" {
		if err := json.Unmarshal(input.Inverted, &rule.Inverted); err != nil {
			return casl.Rule{}, errutil.Invalid("Expected boolean", "permissions", i, "inverted")
		}
	}
	if len(input.Conditions) == 0 || string(input.Conditions) == "null" {
		return rule, nil
	}
	conditions, err := parseConnectionConditions(input.Conditions, i)
	if err != nil {
		return casl.Rule{}, err
	}
	rule.Conditions = conditions
	return rule, nil
}

// parseConnectionConditions accepts `{connectionId?: string | {$eq?, $ne?, $in?}}`, dropping other keys.
func parseConnectionConditions(raw json.RawMessage, i int) (map[string]any, error) {
	var conditions map[string]json.RawMessage
	if err := json.Unmarshal(raw, &conditions); err != nil {
		return nil, errutil.Invalid("Expected object", "permissions", i, "conditions")
	}
	connectionID, ok := conditions["connectionId"]
	if !ok {
		return map[string]any{}, nil
	}
	var exact string
	if err := json.Unmarshal(connectionID, &exact); err == nil {
		return map[string]any{"connectionId": exact}, nil
	}
	var operators map[string]json.RawMessage
	if err := json.Unmarshal(connectionID, &operators); err != nil {
		return nil, errutil.Invalid("Invalid input", "permissions", i, "conditions", "connectionId")
	}
	kept := map[string]any{}
	for _, op := range connectionIDOperators {
		value, ok := operators[op]
		if !ok {
			continue
		}
		if op == "$in" {
			var list []string
			if err := json.Unmarshal(value, &list); err != nil || slices.ContainsFunc(list, func(v string) bool { return strings.TrimSpace(v) == "" }) {
				return nil, errutil.Invalid("Invalid input", "permissions", i, "conditions", "connectionId", op)
			}
			for j := range list {
				list[j] = strings.TrimSpace(list[j])
			}
			kept[op] = list
			continue
		}
		var text string
		if err := json.Unmarshal(value, &text); err != nil || text == "" {
			return nil, errutil.Invalid("Invalid input", "permissions", i, "conditions", "connectionId", op)
		}
		kept[op] = text
	}
	return map[string]any{"connectionId": kept}, nil
}
