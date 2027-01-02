package server

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestParseAppConnectionOverrides_KeepsOnlyOverridableKeys(t *testing.T) {
	overrides, err := parseAppConnectionOverrides([]byte(`{
		"INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID": "override-id",
		"INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_SECRET": "",
		"INF_APP_CONNECTION_AZURE_CLIENT_ID": "shared-azure-app",
		"CLIENT_ID_GOOGLE_LOGIN": "google",
		"V4_ROLLOUT_PERCENTAGE": 50
	}`))
	require.NoError(t, err)
	require.Equal(t, map[string]string{
		"INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID":     "override-id",
		"INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_SECRET": "",
	}, overrides)

	_, err = parseAppConnectionOverrides([]byte("not json"))
	require.Error(t, err)
}
