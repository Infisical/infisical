package accounts_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamAccount_RecordingOverride(t *testing.T) {
	t.Parallel()

	t.Run("should refuse and create nothing when an account overrides its recording bucket without a connection to reach it", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := offlineEnv(t)
		username, password := e.target.NewRole(t)
		body := e.body(accountName(), username, password)
		body["settingsOverrides"] = map[string]any{"recordingS3Config": map[string]any{"bucket": "recordings"}}

		// Action
		res := createAccount(t, e.tn.Admin, body)

		// Assert
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Contains(t, apierr.Message(res.Base().Body), "recording config requires")
		require.Empty(t, accountNames(t, e.tn.Admin, e.folder))
	})
}
