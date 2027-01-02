package server

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestOrgRefusalWithRules_ListsMatchingCustomRules(t *testing.T) {
	custom := `[["list-kmip-servers","kmip-server",0,1],["read","secret-scanning"]]`
	refusal := orgRefusalWithRules([]orgRole{{Role: "member"}, {Role: "custom", Permissions: &custom}}, "list-kmip-servers", "kmip-server")
	require.NotNil(t, refusal)
	assert.Equal(t, 403, refusal.Status)
	assert.Equal(t, "PermissionDenied", refusal.Name)
	assert.Equal(t, "You are not allowed to list-kmip-servers on kmip-server", refusal.Message)
	details, err := json.Marshal(refusal.Details)
	require.NoError(t, err)
	assert.JSONEq(t, `[{"action":["list-kmip-servers"],"inverted":true,"subject":["kmip-server"]}]`, string(details))
}

func TestOrgRefusalWithRules_BuiltInRolesGiveEmptyDetails(t *testing.T) {
	refusal := orgRefusalWithRules([]orgRole{{Role: "no-access"}}, "edit-kmip-servers", "kmip-server")
	require.NotNil(t, refusal)
	details, err := json.Marshal(refusal.Details)
	require.NoError(t, err)
	assert.JSONEq(t, `[]`, string(details))
}
