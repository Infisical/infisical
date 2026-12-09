package appconnections_test

import (
	"bytes"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/buildkite"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

func TestBuildkiteAppConnection_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a token missing a scope a sync needs, naming the scope", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		token := id.Nonce()
		bk := buildkite.Open(t, fixture.FakenetAdmin(t, tn), token)
		bk.Seed(t, buildkite.WithScopes("read_organizations", "read_clusters", "read_pipelines", "read_secrets_details"))
		body, err := fixture.BuildkiteAPITokenAppConnectionBody("refused-"+id.Short(), token)
		require.NoError(t, err)

		// Action
		res, err := tn.Admin.API.CreateBuildkiteAppConnectionWithBodyWithResponse(t.Context(),
			"application/json", bytes.NewReader(body))

		// Assert
		require.NoError(t, err)
		require.Equal(t, 1, bk.Received(t, "GET", "/v2/access-token"), "Infisical never checked the token with Buildkite")
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "creating the connection: %s", apierr.Body(res.Body))
		require.Contains(t, string(res.Body), "missing the write_secrets scope")
	})
}
