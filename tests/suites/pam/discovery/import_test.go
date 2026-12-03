package discovery_test

import (
	"github.com/Infisical/infisical/tests/fakes/license"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamDiscovery_Import(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should import a discovered account once, only through its own source, into the chosen folder with the role as username, and keep it after the source is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, true)
		role, _ := e.target.NewRole(t)
		src := e.newSource(t)
		other := e.newSource(t)
		e.scan(t, src.ID)
		found, ok := e.stagedRole(t, src.ID, role)
		require.True(t, ok)
		name := "imported-" + role[2:]
		dest := pam.NewFolder(t, e.tn)
		body := e.importBody(found.ID, name)
		body["folderId"] = dest.ID

		// Action
		res, results := importAs(t, e.tn.Admin, other.ID, body)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "importing through another source: %s", apierr.Body(res.Body))
		require.Len(t, results, 1)
		require.Equal(t, "error", results[0].Status)
		require.NotNil(t, results[0].Message)
		require.Equal(t, "Discovered account not found", *results[0].Message)
		require.Empty(t, accountNamed(t, e.tn.Admin, dest.ID, name))

		// Action
		res, results = importAs(t, e.tn.Admin, src.ID, body)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "importing: %s", apierr.Body(res.Body))
		require.Len(t, results, 1)
		require.Equal(t, "imported", results[0].Status)
		got := accountNamed(t, e.tn.Admin, dest.ID, name)
		require.Len(t, got, 1)
		require.Equal(t, *results[0].AccountID, got[0].ID.String())
		require.Equal(t, role, accountUsername(t, e.tn.Admin, got[0].ID))
		_, ok = e.stagedRole(t, src.ID, role)
		require.False(t, ok)

		// Action
		_, again := importAs(t, e.tn.Admin, src.ID, body)

		// Assert
		require.Len(t, again, 1)
		require.Equal(t, results[0].AccountID, again[0].AccountID)
		require.Len(t, accountNamed(t, e.tn.Admin, dest.ID, name), 1)

		// Action
		del, err := e.tn.Admin.API.DeletePostgresPamDiscoverySourceWithResponse(t.Context(), src.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, del.StatusCode(), "deleting: %s", apierr.Body(del.Body))
		require.Equal(t, []managedAccount{{ID: got[0].ID, Name: name}}, accountNamed(t, e.tn.Admin, dest.ID, name))
	})

	t.Run("should report the plan limit for an account the import would put past the PAM account cap and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnvFor(t, h.NewTenant(t, harness.WithPlan(license.Enterprise().With(license.MaxPAMAccounts, 1))), true)
		role, _ := e.target.NewRole(t)
		src := e.newSource(t)
		e.scan(t, src.ID)
		found, ok := e.stagedRole(t, src.ID, role)
		require.True(t, ok)
		name := "imported-" + role[2:]

		// Action
		res, results := importAs(t, e.tn.Admin, src.ID, e.importBody(found.ID, name))

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "importing: %s", apierr.Body(res.Body))
		require.Len(t, results, 1)
		require.Equal(t, "error", results[0].Status)
		require.NotNil(t, results[0].Message)
		require.Contains(t, *results[0].Message, "plan limit reached")
		require.Empty(t, accountNamed(t, e.tn.Admin, e.folder.ID, name))
	})

	t.Run("should refuse an import with no accounts", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		before := accountsInFolder(t, e.tn.Admin, e.folder.ID)

		// Action
		res, _ := importAs(t, e.tn.Admin, src.ID, map[string]any{"folderId": e.folder.ID, "accounts": []any{}})

		// Assert
		require.Equal(t, http.StatusUnprocessableEntity, res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, before, accountsInFolder(t, e.tn.Admin, e.folder.ID))
	})

	t.Run("should refuse a PAM member who is not an admin and import nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		member := newPamMember(t, e.tn)
		before := accountsInFolder(t, e.tn.Admin, e.folder.ID)

		// Action
		res, _ := importAs(t, member, src.ID, e.importBody(uuid.New(), "imported"))

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, adminRequiredMessage, apierr.Message(res.Body))
		require.Equal(t, before, accountsInFolder(t, e.tn.Admin, e.folder.ID))
	})

	t.Run("should refuse an import into a source another tenant owns", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		other := newEnv(t, h, false)

		// Action
		res, _ := importAs(t, other.tn.Admin, src.ID, other.importBody(uuid.New(), "imported"))

		// Assert
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, notFoundMessage(src.ID), apierr.Message(res.Body))
		require.Equal(t, []managedAccount{{ID: other.cred.ID, Name: other.cred.Name}}, accountsInFolder(t, other.tn.Admin, other.folder.ID))
	})
}

func TestPamDiscovery_Stale(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list an imported account as stale and flag it only once its role is dropped and the source rescans", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, true)
		role, _ := e.target.NewRole(t)
		src := e.newSource(t)
		e.scan(t, src.ID)
		found, ok := e.stagedRole(t, src.ID, role)
		require.True(t, ok)
		name := "imported-" + role[2:]
		accountID := e.importOne(t, src.ID, found.ID, name)

		// Action
		e.scan(t, src.ID)

		// Assert
		require.Empty(t, staleAccounts(t, e.tn.Admin, src.ID))
		require.Equal(t, []managedAccount{{ID: accountID, Name: name}}, accountNamed(t, e.tn.Admin, e.folder.ID, name))

		// Action
		e.target.DropRole(t, role)
		got := e.scan(t, src.ID)

		// Assert
		require.Equal(t, "completed", got.Status)
		stale := staleAccounts(t, e.tn.Admin, src.ID)
		require.Len(t, stale, 1)
		require.Equal(t, accountID.String(), stale[0].AccountID)
		require.Equal(t, name, stale[0].Name)
		require.Equal(t, e.folder.ID.String(), *stale[0].FolderID)
		require.Equal(t, []managedAccount{{ID: accountID, Name: name, IsStale: true}}, accountNamed(t, e.tn.Admin, e.folder.ID, name))
	})

	t.Run("should refuse a PAM member who is not an admin when they list stale accounts", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		member := newPamMember(t, e.tn)

		// Action
		res, err := member.API.ListPamStaleAccountsWithResponse(t.Context(), src.ID, &api.ListPamStaleAccountsParams{})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, adminRequiredMessage, apierr.Message(res.Body))
	})
}

func TestPamDiscovery_DiscoveredAccounts(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a PAM member who is not an admin when they list discovered accounts", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		member := newPamMember(t, e.tn)

		// Action
		res, err := member.API.ListPamDiscoveredAccountsWithResponse(t.Context(), src.ID, nil)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, adminRequiredMessage, apierr.Message(res.Body))
	})

	t.Run("should not list the discovered accounts of a source another tenant owns", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.ListPamDiscoveredAccountsWithResponse(t.Context(), src.ID, nil)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, notFoundMessage(src.ID), apierr.Message(res.Body))
	})
}
