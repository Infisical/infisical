package bootstrap

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestParseRunModes(t *testing.T) {
	for value, want := range map[string]RunModes{
		"":                         {RunModeAPI, RunModeGeneralWorkers, RunModeSecretScanning},
		"  ":                       {RunModeAPI, RunModeGeneralWorkers, RunModeSecretScanning},
		"api":                      {RunModeAPI},
		" API , general-workers ,": {RunModeAPI, RunModeGeneralWorkers},
		"secret-scanning":          {RunModeSecretScanning},
	} {
		modes, err := ParseRunModes(value)
		require.NoError(t, err, value)
		require.Equal(t, want, modes, value)
	}
}

func TestParseRunModes_Rejects(t *testing.T) {
	_, err := ParseRunModes("api,cron")
	require.EqualError(t, err, "INFISICAL_RUN_MODES must be a comma-separated list of: api, general-workers, secret-scanning")

	_, err = ParseRunModes(",")
	require.EqualError(t, err, "INFISICAL_RUN_MODES must name at least one run mode")
}

func TestRunModes_API(t *testing.T) {
	require.True(t, RunModes{RunModeGeneralWorkers, RunModeAPI}.API())
	require.False(t, RunModes{RunModeGeneralWorkers}.API())
}

func TestRunModes_Workers(t *testing.T) {
	require.False(t, RunModes{RunModeAPI}.Workers())
	require.True(t, RunModes{RunModeAPI, RunModeGeneralWorkers}.Workers())
	require.True(t, RunModes{RunModeSecretScanning}.Workers())
	require.False(t, RunModes{RunModeSecretScanning}.API())
}
