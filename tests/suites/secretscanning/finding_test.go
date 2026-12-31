package secretscanning_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/secretscanning"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestFinding_Reopen(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should reopen a resolved finding when a new commit leaks the same secret", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ds := secretscanning.NewGitLabDataSource(t, tn)
		leak := "GITHUB_TOKEN=" + secretscanning.LeakedToken() + "\n"
		ds.Push(t, secretscanning.Commit(leak))
		found := secretscanning.WaitForFinding(t, tn.Admin, ds.ID, func(secretscanning.Finding) bool { return true })
		resolved, err := tn.Admin.API.UpdateSecretScanningFindingWithResponse(t.Context(), found.ID.String(),
			api.UpdateSecretScanningFindingJSONRequestBody{Status: new(api.UpdateSecretScanningFindingJSONBodyStatusResolved)})
		require.NoError(t, err)
		require.NotNilf(t, resolved.JSON200, "resolving the finding returned %d: %s", resolved.StatusCode(), apierr.Body(resolved.Body))
		require.Equal(t, "resolved", secretscanning.Findings(t, tn.Admin, ds.ID)[0].Status)

		// Action
		ds.Push(t, secretscanning.Commit(leak))

		// Assert
		reopened := secretscanning.WaitForFinding(t, tn.Admin, ds.ID, func(f secretscanning.Finding) bool {
			return f.Status == "unresolved"
		})
		require.Equal(t, found.ID, reopened.ID)
		require.Equal(t, 2, reopened.LocationCount)
		require.Len(t, secretscanning.Findings(t, tn.Admin, ds.ID), 1)
	})
}
