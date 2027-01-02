package models_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func TestValidateTTLMirrorsMs(t *testing.T) {
	_, err := models.ValidateTTL("")
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, 400, e.Status)

	for value, want := range map[string]string{
		"forever": "",
		"1h":      "",
		"30s":     "TTL must be a greater than 1min",
		"11y":     "TTL must be less than 10 years",
	} {
		issue, err := models.ValidateTTL(value)
		require.NoError(t, err, value)
		require.Equal(t, want, issue, value)
	}
}
