package handler

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"
)

func rulesFrom(t *testing.T, body string) []roleRuleInput {
	t.Helper()
	var raw []roleRuleInput
	require.NoError(t, json.Unmarshal([]byte(body), &raw))
	return raw
}

func TestParseRoleRules(t *testing.T) {
	rules, err := parseRoleRules(rulesFrom(t, `[
		{"subject":"member","action":"read","inverted":true,"conditions":{"x":1}},
		{"subject":"app-connections","action":["connect"],"inverted":true,"conditions":{"connectionId":{"$in":[" a "],"$glob":"x"}}}
	]`))
	require.NoError(t, err)
	encoded, err := json.Marshal(rules)
	require.NoError(t, err)
	require.JSONEq(t, `[{"action":["read"],"subject":"member"},
		{"action":["connect"],"subject":"app-connections","inverted":true,"conditions":{"connectionId":{"$in":["a"]}}}]`, string(encoded))
}

func TestParseRoleRulesRejects(t *testing.T) {
	for name, body := range map[string]string{
		"unknown subject":   `[{"subject":"secrets","action":"read"}]`,
		"action not listed": `[{"subject":"workspace","action":"read"}]`,
		"empty action list": `[{"subject":"member","action":[]}]`,
		"empty connection":  `[{"subject":"app-connections","action":"read","conditions":{"connectionId":{"$eq":""}}}]`,
	} {
		t.Run(name, func(t *testing.T) {
			_, err := parseRoleRules(rulesFrom(t, body))
			require.Error(t, err)
		})
	}
}

func TestValidateRoleSlug(t *testing.T) {
	slug, err := validateRoleSlug("  auditor ")
	require.NoError(t, err)
	require.Equal(t, "auditor", slug)
	for _, bad := range []string{"", "Admin Role", "admin", "custom"} {
		_, err := validateRoleSlug(bad)
		require.Error(t, err, bad)
	}
}
