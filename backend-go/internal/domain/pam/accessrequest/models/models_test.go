package models

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func ptr(s string) *string { return &s }

func TestParseAccountPath(t *testing.T) {
	p, err := ParseAccountPath("prod/db-admin")
	require.NoError(t, err)
	require.Equal(t, AccountPath{Folder: "prod", Account: "db-admin"}, p)

	p, err = ParseAccountPath("prod/team/admin")
	require.NoError(t, err)
	require.Equal(t, "team/admin", p.Account)

	for _, bad := range []string{"prod", "/admin", "prod/"} {
		_, err := ParseAccountPath(bad)
		require.ErrorContains(t, err, "Path must be in the format 'folderName/accountName'")
	}
}

func TestCreateInputValidate(t *testing.T) {
	require.ErrorContains(t, (&CreateInput{Duration: "1h"}).Validate(), "Either 'accountId' or 'path' is required")

	in := &CreateInput{AccountID: ptr("a"), BreakGlass: true, Reason: ptr("   short    ")}
	require.ErrorContains(t, in.Validate(), "A reason of at least 10 characters is required to break glass")

	in.Reason = ptr("  production outage  ")
	require.NoError(t, in.Validate())
	require.Equal(t, "production outage", *in.TrimmedReason())

	require.Nil(t, (&CreateInput{Reason: ptr("   ")}).TrimmedReason())
}

func TestAccountInvariants(t *testing.T) {
	a := &Account{ProjectID: "p"}
	require.True(t, a.BelongsTo("p"))
	require.False(t, a.BelongsTo("q"))
	require.ErrorContains(t, a.AssertInFolder(), "Account must be in a folder to require approval")
	a.FolderID = ptr("f")
	require.NoError(t, a.AssertInFolder())
}
