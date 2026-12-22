package metadata_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestSecretMetadata_Write(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	create := func(t *testing.T, proj *fixture.Project, metadata entry) *api.CreateSecretV4Response {
		t.Helper()
		res, err := proj.Tenant().Admin.API.CreateSecretV4WithResponse(t.Context(), "LABELLED", api.CreateSecretV4JSONRequestBody{
			ProjectId: proj.ID, Environment: "dev", SecretValue: "v", SecretMetadata: &[]entry{metadata},
		})
		require.NoError(t, err)
		return res
	}

	t.Run("should refuse a metadata key over 255 characters and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))

		// Action
		res := create(t, proj, plain(strings.Repeat("k", 256), "v"))

		// Assert
		require.Equalf(t, http.StatusUnprocessableEntity, res.StatusCode(), "creating returned %s", res.Body)
		require.Contains(t, string(res.Body), "String must contain at most 255 character(s)")
		require.Empty(t, secretmanager.ListSecrets(t, proj, "dev"))
	})

	t.Run("should refuse a metadata value over 1020 characters and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))

		// Action
		res := create(t, proj, plain("k", strings.Repeat("v", 1021)))

		// Assert
		require.Equalf(t, http.StatusUnprocessableEntity, res.StatusCode(), "creating returned %s", res.Body)
		require.Contains(t, string(res.Body), "String must contain at most 1020 character(s)")
		require.Empty(t, secretmanager.ListSecrets(t, proj, "dev"))
	})

	t.Run("should replace the metadata set on update", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		createWithMetadata(t, proj, "LABELLED", plain("dropped", "1"), plain("changed", "2"))
		replacement := []entry{plain("changed", "3"), plain("added", "4")}

		// Action
		res, err := tn.Admin.API.UpdateSecretV4WithResponse(t.Context(), "LABELLED", api.UpdateSecretV4JSONRequestBody{
			ProjectId: proj.ID, Environment: "dev", SecretMetadata: &replacement,
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "updating returned %s", res.Body)
		require.Equal(t, map[string]string{"changed": "3", "added": "4"}, metadataOf(t, proj, "LABELLED"))
	})

	t.Run("should store every entry when a secret is created with more than 50", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		entries, want := numberedEntries(120)

		// Action
		createWithMetadata(t, proj, "LABELLED", entries...)

		// Assert
		require.Equal(t, want, metadataOf(t, proj, "LABELLED"))
	})

	t.Run("should store every entry when an update sends more than 50", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		createWithMetadata(t, proj, "LABELLED", plain("dropped", "1"))
		replacement, want := numberedEntries(120)

		// Action
		res, err := tn.Admin.API.UpdateSecretV4WithResponse(t.Context(), "LABELLED", api.UpdateSecretV4JSONRequestBody{
			ProjectId: proj.ID, Environment: "dev", SecretMetadata: &replacement,
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "updating returned %s", res.Body)
		require.Equal(t, want, metadataOf(t, proj, "LABELLED"))
	})

	// 20,000 entries take more parameters than Postgres allows in one statement, so they have to be inserted in chunks.
	t.Run("should store every entry when a batch create sends 20,000 across its secrets", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		entries, want := numberedEntries(10_000)
		body := api.CreateManySecretsV4JSONRequestBody{ProjectId: proj.ID, Environment: "dev"}
		body.Secrets = slices.Grow(body.Secrets, 2)[:2]
		body.Secrets[0].SecretKey, body.Secrets[0].SecretMetadata = "A", &entries
		body.Secrets[1].SecretKey, body.Secrets[1].SecretMetadata = "B", &entries

		// Action
		res, err := tn.Admin.API.CreateManySecretsV4WithResponse(t.Context(), body)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "batch create returned %s", apierr.Body(res.Body))
		require.Equal(t, want, metadataOf(t, proj, "A"))
		require.Equal(t, want, metadataOf(t, proj, "B"))
	})

	t.Run("should store every entry when a batch update sends 20,000 across its secrets", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		createWithMetadata(t, proj, "A", plain("dropped", "1"))
		createWithMetadata(t, proj, "B", plain("dropped", "1"))
		entries, want := numberedEntries(10_000)
		body := api.UpdateManySecretsV4JSONRequestBody{ProjectId: proj.ID, Environment: "dev"}
		body.Secrets = slices.Grow(body.Secrets, 2)[:2]
		body.Secrets[0].SecretKey, body.Secrets[0].SecretMetadata = "A", &entries
		body.Secrets[1].SecretKey, body.Secrets[1].SecretMetadata = "B", &entries

		// Action
		res, err := tn.Admin.API.UpdateManySecretsV4WithResponse(t.Context(), body)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "batch update returned %s", apierr.Body(res.Body))
		require.Equal(t, want, metadataOf(t, proj, "A"))
		require.Equal(t, want, metadataOf(t, proj, "B"))
	})
}
