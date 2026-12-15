package iac_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func (proj *iacProject) importState(t *testing.T, as *harness.Principal, state []byte) *api.ImportIacStateResponse {
	t.Helper()
	res, err := as.API.ImportIacStateWithBodyWithResponse(t.Context(), proj.project.ID, "application/json", bytes.NewReader(state))
	require.NoError(t, err)
	return res
}

func TestIacState_Import(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should give the next run the state an admin imported into a project that had none", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		state := stateDocument(t, 7)

		// Action
		imported := proj.importState(t, tn.Admin, state)
		_, apply := proj.applying(t)
		read, err := apply.api.GetIacJobStateWithResponse(t.Context())
		require.NoError(t, err)
		current, err := tn.Admin.API.GetIacStateWithResponse(t.Context(), proj.project.ID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, imported.JSON200, "importing returned %d: %s", imported.StatusCode(), apierr.Body(imported.Body))
		require.EqualValues(t, 1, imported.JSON200.StateVersion.Version)
		require.EqualValues(t, 1, imported.JSON200.StateVersion.ResourceCount)
		require.Equal(t, http.StatusOK, read.StatusCode())
		require.Equal(t, string(state), string(read.Body), "the run did not receive the imported file byte for byte")
		require.NotNil(t, current.JSON200)
		require.NotNil(t, current.JSON200.State)
		require.Equal(t, imported.JSON200.StateVersion.Id, current.JSON200.State.Version.Id)
		require.Equal(t, "null_resource.example", current.JSON200.State.Resources[0].Address)
		audited := fixture.RequireAuditedBy(t, tn, tn.Admin, "iac-state-import", "stateVersionId", imported.JSON200.StateVersion.Id)
		require.Nil(t, audited["replacedStateVersionId"])
	})

	t.Run("should import into a project nobody has opened yet", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("infra-management"))

		// Action
		imported, err := tn.Admin.API.ImportIacStateWithBodyWithResponse(t.Context(), project.ID, "application/json",
			bytes.NewReader(stateDocument(t, 3)))

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, imported.JSON200, "importing returned %d: %s", imported.StatusCode(), apierr.Body(imported.Body))
		current, err := tn.Admin.API.GetIacStateWithResponse(t.Context(), project.ID)
		require.NoError(t, err)
		require.NotNil(t, current.JSON200)
		require.NotNil(t, current.JSON200.State)
		require.Equal(t, imported.JSON200.StateVersion.Id, current.JSON200.State.Version.Id)
	})

	t.Run("should keep the earlier version when an admin imports over existing state", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.applied(t, 1)
		before, err := tn.Admin.API.GetIacStateWithResponse(t.Context(), proj.project.ID)
		require.NoError(t, err)
		require.NotNil(t, before.JSON200)
		require.NotNil(t, before.JSON200.State)
		firstID := uuid.MustParse(before.JSON200.State.Version.Id)

		// Action
		imported := proj.importState(t, tn.Admin, stateDocument(t, 2))
		again := proj.importState(t, tn.Admin, stateDocument(t, 2))
		first, err := tn.Admin.API.DownloadIacStateVersionWithResponse(t.Context(), proj.project.ID, firstID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, imported.JSON200, "importing returned %d: %s", imported.StatusCode(), apierr.Body(imported.Body))
		require.EqualValues(t, 2, imported.JSON200.StateVersion.Version)
		require.Equal(t, http.StatusConflict, again.StatusCode(), "importing the current state again made another version")
		require.Equal(t, 2, proj.stateVersions(t))
		require.Equalf(t, http.StatusOK, first.StatusCode(), "downloading the earlier version: %s", apierr.Body(first.Body))
		require.JSONEq(t, string(stateDocument(t, 1)), string(first.Body))
		audited := fixture.RequireAuditedBy(t, tn, tn.Admin, "iac-state-import", "stateVersionId", imported.JSON200.StateVersion.Id)
		require.Equal(t, firstID.String(), audited["replacedStateVersionId"])
		require.EqualValues(t, 1, audited["replacedVersion"])
	})

	t.Run("should store a multi-megabyte state file unchanged", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		state, err := json.Marshal(map[string]any{
			"version": 4, "serial": 1, "lineage": "5d0bb1a4-6a0c-4c1b-9d4e-2f1f3c7c9a10",
			"outputs":   map[string]any{"padding": map[string]any{"value": strings.Repeat("x", 3*1024*1024), "type": "string"}},
			"resources": []any{},
		})
		require.NoError(t, err)

		// Action
		imported := proj.importState(t, tn.Admin, state)

		// Assert
		require.NotNilf(t, imported.JSON200, "importing returned %d: %s", imported.StatusCode(), apierr.Body(imported.Body))
		stored, err := tn.Admin.API.DownloadIacStateVersionWithResponse(t.Context(), proj.project.ID, uuid.MustParse(imported.JSON200.StateVersion.Id))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, stored.StatusCode(), "downloading: %s", apierr.Body(stored.Body))
		require.True(t, bytes.Equal(state, stored.Body), "the stored state differs from the %d bytes that were imported", len(state))
	})

	t.Run("should refuse an operator importing state", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		operator := proj.project.NewUser(t, fixture.WithRoles(roleOperator))

		// Action
		refused := proj.importState(t, operator, stateDocument(t, 1))

		// Assert
		require.Equal(t, http.StatusForbidden, refused.StatusCode())
		require.Equal(t, 0, proj.stateVersions(t))
	})

	t.Run("should refuse an import while a run holds the project", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		_, apply := proj.applying(t)

		// Action
		refused := proj.importState(t, tn.Admin, stateDocument(t, 1))
		written := apply.writeState(t, stateDocument(t, 2))

		// Assert
		require.Equal(t, http.StatusConflict, refused.StatusCode())
		require.Contains(t, apierr.Body(refused.Body), "A run is in progress")
		require.Equalf(t, http.StatusOK, written.StatusCode(), "the run's own write: %s", apierr.Body(written.Body))
		require.Equal(t, 1, proj.stateVersions(t))
	})

	t.Run("should refuse an import while someone else has the project locked and allow the holder's", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		other := proj.project.NewUser(t, fixture.WithRoles("admin"))
		locked, err := tn.Admin.API.LockIacStateWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			bytes.NewReader([]byte(`{"reason":"migrating state"}`)))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, locked.StatusCode(), "locking: %s", apierr.Body(locked.Body))

		// Action
		refused := proj.importState(t, other, stateDocument(t, 1))
		versionsAfterRefusal := proj.stateVersions(t)
		allowed := proj.importState(t, tn.Admin, stateDocument(t, 1))

		// Assert
		require.Equal(t, http.StatusConflict, refused.StatusCode())
		require.Equal(t, 0, versionsAfterRefusal)
		require.Equalf(t, http.StatusOK, allowed.StatusCode(), "the lock holder's import: %s", apierr.Body(allowed.Body))
		require.NotNil(t, proj.lock(t).JSON200.Settings.Lock, "importing released the lock")
	})

	t.Run("should refuse a file that is not a current-format state", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		oldFormat, err := json.Marshal(map[string]any{"version": 3, "serial": 1, "lineage": "abc", "modules": []any{}})
		require.NoError(t, err)
		noLineage, err := json.Marshal(map[string]any{"version": 4, "serial": 1, "resources": []any{}})
		require.NoError(t, err)

		// Action
		notJSON := proj.importState(t, tn.Admin, []byte("resource \"null_resource\" \"example\" {}"))
		old := proj.importState(t, tn.Admin, oldFormat)
		incomplete := proj.importState(t, tn.Admin, noLineage)

		// Assert
		require.Equal(t, http.StatusBadRequest, notJSON.StatusCode())
		require.Contains(t, apierr.Body(notJSON.Body), "not valid JSON")
		require.Equal(t, http.StatusBadRequest, old.StatusCode())
		require.Contains(t, apierr.Body(old.Body), "format version 4")
		require.Equal(t, http.StatusBadRequest, incomplete.StatusCode())
		require.Contains(t, apierr.Body(incomplete.Body), "lineage")
		require.Equal(t, 0, proj.stateVersions(t))
	})
}
