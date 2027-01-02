package models

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestAssertTemporaryParameters_TargetPrincipalNeedsPassword(t *testing.T) {
	target := json.RawMessage(`{"dn":"CN=svc,DC=example,DC=com","rotationMethod":"target-principal"}`)
	require.ErrorContains(t, TypeLdapPassword.AssertTemporaryParameters(target, nil), "Password required")
	require.ErrorContains(t, TypeLdapPassword.AssertTemporaryParameters(target, json.RawMessage(`{"password":""}`)), "Password required")
	require.NoError(t, TypeLdapPassword.AssertTemporaryParameters(target, json.RawMessage(`{"password":"current"}`)))
	require.NoError(t, TypeLdapPassword.AssertTemporaryParameters(json.RawMessage(`{"dn":"CN=svc,DC=example,DC=com"}`), nil))
	require.NoError(t, TypePostgresCredentials.AssertTemporaryParameters(target, nil))
}
