package runmode_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/runmode"
)

func TestParse_DefaultsToEveryMode(t *testing.T) {
	modes, err := runmode.Parse("")
	require.NoError(t, err)
	require.Equal(t, runmode.All(), modes)
}

func TestParse_TrimsAndLowercases(t *testing.T) {
	modes, err := runmode.Parse(" API , Secret-Scanning,")
	require.NoError(t, err)
	require.Equal(t, runmode.Modes{API: true, SecretScanning: true}, modes)
}

func TestParse_RejectsUnknownMode(t *testing.T) {
	_, err := runmode.Parse("api,workers")
	require.ErrorContains(t, err, "INFISICAL_RUN_MODES must be a comma-separated list of: api, general-workers, secret-scanning")
}

func TestParse_RejectsListWithoutAnyMode(t *testing.T) {
	_, err := runmode.Parse(",")
	require.ErrorContains(t, err, "must name at least one run mode")
}
