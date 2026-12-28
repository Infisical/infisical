package project_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func TestProject_Restore(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should restore a deleted Secrets Management project with its slug, for an org admin", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		del, err := tn.Admin.API.DeleteProjectWithResponse(t.Context(), proj.ID, nil)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, del.StatusCode(), "deleting the project: %s", del.Body)

		// Action
		res, err := tn.Admin.API.RestoreProjectWithResponse(t.Context(), proj.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "restoring the project: %s", res.Body)
		require.Equal(t, proj.ID, res.JSON200.Project.Id)
		require.Equal(t, proj.Slug, res.JSON200.Project.Slug)
		again, err := tn.Admin.API.RestoreProjectWithResponse(t.Context(), proj.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusNotFound, again.StatusCode(), "restoring a live project: %s", again.Body)
	})

	t.Run("should refuse restoring to an org member without access to all projects and leave it deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		member := tn.NewUser(t, harness.OrgRole("member"))
		del, err := tn.Admin.API.DeleteProjectWithResponse(t.Context(), proj.ID, nil)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, del.StatusCode(), "deleting the project: %s", del.Body)

		// Action
		res, err := member.API.RestoreProjectWithResponse(t.Context(), proj.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "restoring as a member: %s", res.Body)
		get, err := tn.Admin.API.GetProjectByIdWithResponse(t.Context(), proj.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusNotFound, get.StatusCode(), "reading the deleted project: %s", get.Body)
	})

	t.Run("should not restore another org's deleted project", func(t *testing.T) {
		t.Parallel()

		// Setup
		owner := h.NewTenant(t)
		other := h.NewTenant(t)
		proj := fixture.NewProject(t, owner, fixture.WithProjectType("secret-manager"))
		del, err := owner.Admin.API.DeleteProjectWithResponse(t.Context(), proj.ID, nil)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, del.StatusCode(), "deleting the project: %s", del.Body)

		// Action
		res, err := other.Admin.API.RestoreProjectWithResponse(t.Context(), proj.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusNotFound, res.StatusCode(), "restoring from another org: %s", res.Body)
	})
}
