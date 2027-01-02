package models

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNormalizeParametersTrims(t *testing.T) {
	out, err := TypeAzureClientSecret.NormalizeParameters(json.RawMessage(`{"objectId":" obj ","clientId":"client"}`))
	require.NoError(t, err)
	assert.JSONEq(t, `{"objectId":"obj","clientId":"client"}`, string(out))
}

func TestNormalizeParametersRejects(t *testing.T) {
	cases := []struct {
		t    Type
		raw  string
		want string
	}{
		{TypePostgresCredentials, `{"username1":" ","username2":"b"}`, "Username1 Required"},
		{TypePostgresCredentials, `{"username1":"a","username2":"b","rotationStatement":"ALTER {{user}}"}`, "Invalid expression detected in rotation statement"},
		{TypePostgresCredentials, `{"username1":"a","username2":"b","rotationStatement":"ALTER {{username}}"}`, "Rotation statement must have username and password template expression"},
		{TypeRedisCredentials, `{}`, "Required"},
		{TypeGcpServiceAccountKey, `{"serviceAccountEmail":"not-an-email"}`, "Service account email must be a valid email address"},
		{TypeLdapPassword, `{"dn":"not a dn"}`, "Invalid DN/UPN format"},
		{TypeLdapPassword, `{"dn":"CN=a,DC=b","rotationMethod":"x"}`, "Invalid enum value. Expected 'connection-principal' | 'target-principal', received 'x'"},
		{TypeUnixLinuxLocalAccount, `{"username":"bad name"}`, "Name can only contain alphanumeric characters, dashes, underscores, and spaces"},
		{TypeUnixLinuxLocalAccount, `{"username":"a","passwordRequirements":{"length":2,"required":{"digits":2,"lowercase":1,"uppercase":0,"symbols":0}}}`, "Sum of required characters cannot exceed the total length"},
		{TypeUnixLinuxLocalAccount, `{"username":"a","passwordRequirements":{"length":2,"required":{"digits":0,"lowercase":0,"uppercase":0,"symbols":0}}}`, "At least one character type must be required"},
	}
	for _, tc := range cases {
		_, err := tc.t.NormalizeParameters(json.RawMessage(tc.raw))
		require.ErrorContains(t, err, tc.want, tc.raw)
	}
}

func TestNormalizeParametersAccepts(t *testing.T) {
	for typ, raw := range map[Type]string{
		TypeLdapPassword:          `{"dn":"alice@example.com","rotationMethod":"target-principal"}`,
		TypeGcpServiceAccountKey:  `{"serviceAccountEmail":"sa@project.iam.gserviceaccount.com"}`,
		TypeMySQLCredentials:      `{"username1":"a","username2":"b","rotationStatement":"ALTER USER '{{username}}' IDENTIFIED BY '{{password}}'"}`,
		TypeUnixLinuxLocalAccount: `{"username":"svc_user-1","useSudo":true}`,
	} {
		_, err := typ.NormalizeParameters(json.RawMessage(raw))
		require.NoError(t, err, raw)
	}
}
