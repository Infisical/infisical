package handler

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
)

func issuesOf(t *testing.T, err error) []errutil.Issue {
	t.Helper()
	var invalid *errutil.ValidationError
	require.ErrorAs(t, err, &invalid)
	return invalid.Issues
}

func TestParseBody_NormalizesCredentialsAndDropsUnknownKeys(t *testing.T) {
	credentials, filters, err := parseBody(sumoLogicSchema, json.RawMessage(`{"url":"https://c.example.com/x","token":" t ","extra":1}`), nil)
	require.NoError(t, err)
	require.JSONEq(t, `{"url":"https://c.example.com/x","token":"t"}`, string(credentials))
	require.Nil(t, filters, "filters not sent stay unset")
}

func TestParseBody_ReportsMissingAndInvalidCredentialsUnderTheirPath(t *testing.T) {
	_, _, err := parseBody(datadogSchema, json.RawMessage(`{"token":"nope"}`), nil)
	require.Equal(t, []errutil.Issue{
		{Code: "invalid_type", Message: "Required", Path: []any{"credentials", "url"}},
		{Code: "custom", Message: "Invalid Datadog API key format", Path: []any{"credentials", "token"}},
	}, issuesOf(t, err))

	_, _, err = parseBody(datadogSchema, nil, nil)
	require.Equal(t, []errutil.Issue{{Code: "invalid_type", Message: "Required", Path: []any{"credentials"}}}, issuesOf(t, err))
}

func TestParseFilters_KeepsAbsentNullAndEmptyApart(t *testing.T) {
	absent, issues := parseFilters(nil)
	require.Nil(t, issues)
	require.Nil(t, absent)

	cleared, issues := parseFilters(json.RawMessage(`null`))
	require.Nil(t, issues)
	require.Nil(t, cleared.JSON())

	empty, issues := parseFilters(json.RawMessage(`{}`))
	require.Nil(t, issues)
	require.JSONEq(t, `{}`, string(empty.JSON()))

	full, issues := parseFilters(json.RawMessage(`{"products":["pam"],"pamSessionActivity":{"includeOutput":true,"x":1},"unknown":2}`))
	require.Nil(t, issues)
	require.JSONEq(t, `{"products":["pam"],"pamSessionActivity":{"includeOutput":true}}`, string(full.JSON()))
	require.True(t, full.ReceivesSessionActivity())

	off, issues := parseFilters(json.RawMessage(`{"products":[],"pamSessionActivity":null}`))
	require.Nil(t, issues)
	require.JSONEq(t, `{"products":[],"pamSessionActivity":null}`, string(off.JSON()))
	require.False(t, off.ReceivesSessionActivity())
}

func TestParseFilters_RefusesUnknownProductsAndIncompleteSessionActivity(t *testing.T) {
	_, issues := parseFilters(json.RawMessage(`{"products":["pam","nope"],"pamSessionActivity":{}}`))
	require.Equal(t, []errutil.Issue{
		{
			Code:    "invalid_enum_value",
			Message: "Invalid enum value. Expected 'secret-manager' | 'cert-manager' | 'kms' | 'secret-scanning' | 'pam' | 'agent-vault' | 'organization', received 'nope'",
			Path:    []any{"filters", "products", 1},
		},
		{Code: "invalid_type", Message: "Required", Path: []any{"filters", "pamSessionActivity", "includeOutput"}},
	}, issues)

	_, issues = parseFilters(json.RawMessage(`"all"`))
	require.Equal(t, []errutil.Issue{{Code: "invalid_type", Message: "Expected object, received string", Path: []any{"filters"}}}, issues)
}
