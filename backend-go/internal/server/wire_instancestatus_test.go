package server

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestMsDuration_ParsesMsPackageStrings(t *testing.T) {
	cases := map[string]time.Duration{
		"90d":     90 * 24 * time.Hour,
		"15m":     15 * time.Minute,
		"1.5h":    90 * time.Minute,
		"2 days":  48 * time.Hour,
		"1000":    time.Second,
		"1y":      time.Duration(365.25 * 24 * float64(time.Hour)),
		" 10S ":   10 * time.Second,
		"3 weeks": 21 * 24 * time.Hour,
	}
	for input, want := range cases {
		got, err := msDuration(input)
		require.NoError(t, err, input)
		require.Equal(t, want, got, input)
	}
}

func TestMsDuration_RejectsUnknownInput(t *testing.T) {
	for _, input := range []string{"", "soon", "10 fortnights", "d"} {
		_, err := msDuration(input)
		require.Error(t, err, input)
	}
}

func TestAuditLogStorageDisabledByEnv_CurrentNameWinsOverAlias(t *testing.T) {
	t.Setenv("DISABLE_AUDIT_LOG_STORAGE", "true")
	require.True(t, auditLogStorageDisabledByEnv())

	t.Setenv("DISABLE_POSTGRES_AUDIT_LOG_STORAGE", "false")
	require.False(t, auditLogStorageDisabledByEnv())
}
