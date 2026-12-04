package sizelimits_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

const folderPath = "/limits"

var inFolder = secretmanager.WithPath(folderPath)

func value(bytes int) string { return strings.Repeat("a", bytes) }

// fitBytes is the value size that tops a folder holding fillFolder's four full secrets up
// to exactly folderMax, counting each secret as its name plus its value.
const fitBytes = folderMax - 4*(3+valueMax) - len("FIT")

// fillFolder leaves the folder's shared secrets at exactly folderMax bytes, with FIT as
// the secret that lands it there.
func fillFolder(t *testing.T, proj *fixture.Project) {
	t.Helper()
	for i := 1; i <= 4; i++ {
		secretmanager.CreateSecret(t, proj, "dev", fmt.Sprintf("S%02d", i), value(valueMax), inFolder)
	}
	secretmanager.CreateSecret(t, proj, "dev", "FIT", value(fitBytes), inFolder)
}

// folderState is what a refused write must leave as it was: each secret's value and
// version history, and the folder's commits.
type folderState struct {
	Values   map[string]string
	Versions map[string][]string
	Commits  []string
}

func stateOf(t *testing.T, proj *fixture.Project) folderState {
	t.Helper()
	admin := proj.Tenant().Admin.API
	state := folderState{Values: map[string]string{}, Versions: map[string][]string{}}

	for _, s := range secretmanager.ListSecrets(t, proj, "dev", inFolder) {
		state.Values[s.Key] = s.Value
		res, err := admin.ListSecretVersionsWithResponse(t.Context(), s.ID, &api.ListSecretVersionsParams{Offset: 0, Limit: 100})
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "listing versions of %s returned %d: %s", s.Key, res.StatusCode(), apierr.Body(res.Body))
		for _, v := range res.JSON200.SecretVersions {
			state.Versions[s.Key] = append(state.Versions[s.Key], v.Id)
		}
	}

	path := folderPath
	res, err := admin.ListFolderCommitsWithResponse(t.Context(), &api.ListFolderCommitsParams{
		ProjectId: proj.ID, Environment: "dev", Path: &path, Limit: new(float32(100)),
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing commits in %s returned %d: %s", folderPath, res.StatusCode(), apierr.Body(res.Body))
	for _, c := range res.JSON200.Commits {
		state.Commits = append(state.Commits, c.Id)
	}
	return state
}

func requireLimitExceeded(t *testing.T, status int, body []byte, message string) {
	t.Helper()
	require.Equalf(t, http.StatusBadRequest, status, "returned %d: %s", status, apierr.Body(body))
	require.Equal(t, "ResourceLimitExceeded", apierr.Public(t, body)["error"])
	require.Contains(t, apierr.Message(body), message)
}

const folderLimitMessage = "folder '/limits' of environment 'dev' over the 5000 bytes limit for one folder"
