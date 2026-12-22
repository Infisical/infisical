package machineidentity_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

// The generated bodies declare metadata as an anonymous struct; an identical alias is
// assignable to it.
type metadataEntry = struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// numberedMetadata builds n distinct entries, and the key to value map they should read back as.
func numberedMetadata(n int) ([]metadataEntry, map[string]string) {
	entries := make([]metadataEntry, n)
	want := make(map[string]string, n)
	for i := range entries {
		key, value := fmt.Sprintf("k%d", i), fmt.Sprintf("v%d", i)
		entries[i] = metadataEntry{Key: key, Value: value}
		want[key] = value
	}
	return entries, want
}

func TestMachineIdentity_Metadata(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	metadataOf := func(t *testing.T, tn *harness.Tenant, identityID string) map[string]string {
		t.Helper()
		res, err := tn.Admin.API.GetMachineIdentityByIdWithResponse(t.Context(), identityID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.NotNil(t, res.JSON200.Identity.Metadata)
		got := map[string]string{}
		for _, m := range *res.JSON200.Identity.Metadata {
			got[m.Key] = m.Value
		}
		return got
	}

	t.Run("should store every entry when an identity is created with more than 50", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		entries, want := numberedMetadata(120)

		// Action
		res, err := tn.Admin.API.CreateMachineIdentityWithResponse(t.Context(), api.CreateMachineIdentityJSONRequestBody{
			Name: "i-" + id.Short(), OrganizationId: tn.OrgID.String(), Role: new("member"), Metadata: &entries,
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, want, metadataOf(t, tn, res.JSON200.Identity.Id.String()))
	})

	// 20,000 entries take more parameters than Postgres allows in one statement, so they have to be inserted in chunks.
	t.Run("should replace the metadata with every entry when an update sends 20,000", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		identityID := createIdentity(t, tn, api.CreateMachineIdentityJSONRequestBody{
			Metadata: &[]metadataEntry{{Key: "dropped", Value: "1"}},
		})
		entries, want := numberedMetadata(20_000)

		// Action
		res, err := tn.Admin.API.UpdateMachineIdentityWithResponse(t.Context(), identityID.String(),
			api.UpdateMachineIdentityJSONRequestBody{Metadata: &entries})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, want, metadataOf(t, tn, identityID.String()))
	})

	t.Run("should store every entry when a project identity is created with more than 50", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		entries, want := numberedMetadata(120)

		// Action
		created, err := tn.Admin.API.CreateProjectMachineIdentityWithResponse(t.Context(), proj.ID,
			api.CreateProjectMachineIdentityJSONRequestBody{Name: "i-" + id.Short(), Metadata: &entries})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, created.StatusCode(), created.Body)
		require.Equal(t, want, metadataOf(t, tn, created.JSON200.Identity.Id.String()))
	})
}
