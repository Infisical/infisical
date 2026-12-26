package appconnections_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

func TestVercelAppConnection_Create(t *testing.T) {
	t.Parallel()

	t.Run("should accept a token that can list projects when Vercel refuses access to the user profile", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := harness.From(t).NewTenant(t)
		token := id.Nonce()
		fake := vercel.Open(t, fixture.FakenetAdmin(t, tn), token)
		fake.Fail(t, http.MethodGet, "/v2/user", http.StatusNotFound)
		fake.Seed(t, map[string]any{"projects": map[string]vercel.Project{"prj_app": {}}})
		body, err := json.Marshal(map[string]any{
			"name":        "vercel-" + id.Short(),
			"method":      "api-token",
			"credentials": map[string]string{"apiToken": token},
		})
		require.NoError(t, err)

		// Action
		res, err := tn.Admin.API.CreateVercelAppConnectionWithBodyWithResponse(t.Context(),
			"application/json", bytes.NewReader(body))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, res.StatusCode())
		require.Equal(t, 1, fake.Received(t, http.MethodGet, "/v10/projects"))
		require.Zero(t, fake.Received(t, http.MethodGet, "/v2/user"))
	})
}
