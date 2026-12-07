package discovery_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const adminRequiredMessage = "Discovery requires the PAM product Admin role"

func notFoundMessage(sourceID uuid.UUID) string {
	return "Discovery source with ID '" + sourceID.String() + "' not found"
}

func TestPamDiscovery_Types(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should offer PostgreSQL discovery scanned with a PostgreSQL account", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.ListPamDiscoveryTypesWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "listing discovery types returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		var postgres []string
		for _, ty := range res.JSON200.DiscoveryTypes {
			if ty.Type == "postgres" {
				postgres = append(postgres, ty.Name, string(ty.CredentialAccountType))
			}
		}
		require.Equal(t, []string{"PostgreSQL", "postgres"}, postgres)
	})
}

func TestPamDiscovery_CreateSource(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should save the source with its gateway, credential account and hosts, scheduled manually by default", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		name := "src-" + id.Short()

		// Action
		res := createSourceRes(t, e.tn.Admin, e.sourceBody(name))

		// Assert
		require.NotNilf(t, res.JSON200, "creating returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		got := getSource(t, e.tn.Admin, res.JSON200.Source.Id)
		require.NotNilf(t, got.JSON200, "reading returned %d: %s", got.StatusCode(), apierr.Body(got.Body))
		s := got.JSON200.Source
		require.Equal(t, name, s.Name)
		require.Equal(t, "postgres", s.DiscoveryType)
		require.Equal(t, e.cred.ID, s.CredentialAccountId)
		require.Equal(t, e.gw.ID, *s.GatewayId)
		require.Equal(t, "manual", *s.Schedule)
		require.Nil(t, s.LastRunStatus)
		require.Equal(t, map[string]any{
			"hosts":                []any{e.target.Host},
			"credentialAccountIds": []any{e.cred.ID.String()},
		}, s.DiscoveryConfiguration)
	})

	t.Run("should refuse and keep the original when the same name is created twice", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)

		// Action
		res := createSourceRes(t, e.tn.Admin, e.sourceBody(src.Name))

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, `A discovery source named "`+src.Name+`" already exists`, apierr.Message(res.Body))
		require.Equal(t, []uuid.UUID{src.ID}, sourceIDs(t, e.tn.Admin))
	})

	t.Run("should refuse a source with neither a gateway nor a gateway pool", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		body := e.sourceBody("src-" + id.Short())
		delete(body, "gatewayId")

		// Action
		res := createSourceRes(t, e.tn.Admin, body)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "A gateway or gateway pool is required", apierr.Message(res.Body))
		require.Empty(t, sourceIDs(t, e.tn.Admin))
	})

	t.Run("should refuse a CIDR range as a host", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		body := e.sourceBody("src-" + id.Short())
		body["configuration"].(map[string]any)["hosts"] = []string{"10.0.0.0/24"}

		// Action
		res := createSourceRes(t, e.tn.Admin, body)

		// Assert
		require.Equal(t, http.StatusUnprocessableEntity, res.StatusCode(), apierr.Body(res.Body))
		require.Contains(t, string(res.Body), "CIDR ranges are not supported")
		require.Empty(t, sourceIDs(t, e.tn.Admin))
	})

	t.Run("should refuse a name that is not a slug", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)

		// Action
		res := createSourceRes(t, e.tn.Admin, e.sourceBody("Not A Slug"))

		// Assert
		require.Equal(t, http.StatusUnprocessableEntity, res.StatusCode(), apierr.Body(res.Body))
		require.Empty(t, sourceIDs(t, e.tn.Admin))
	})

	t.Run("should refuse a credential account another tenant owns", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		other := newEnv(t, h, false)
		body := e.sourceBody("src-" + id.Short())
		body["credentialAccountId"] = other.cred.ID
		body["configuration"].(map[string]any)["credentialAccountIds"] = []uuid.UUID{other.cred.ID}

		// Action
		res := createSourceRes(t, e.tn.Admin, body)

		// Assert
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, "Credential account with ID '"+other.cred.ID.String()+"' not found", apierr.Message(res.Body))
		require.Empty(t, sourceIDs(t, e.tn.Admin))
	})

	t.Run("should refuse a gateway another tenant owns", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		other := newEnv(t, h, false)
		body := e.sourceBody("src-" + id.Short())
		body["gatewayId"] = other.gw.ID

		// Action
		res := createSourceRes(t, e.tn.Admin, body)

		// Assert
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, "Gateway not found in your organization", apierr.Message(res.Body))
		require.Empty(t, sourceIDs(t, e.tn.Admin))
	})

	t.Run("should refuse a PAM member who is not an admin and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		member := newPamMember(t, e.tn)

		// Action
		res := createSourceRes(t, member, e.sourceBody("src-"+id.Short()))

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, adminRequiredMessage, apierr.Message(res.Body))
		require.Empty(t, sourceIDs(t, e.tn.Admin))
	})
}

func TestPamDiscovery_GetSource(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should not find a source another tenant owns", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		other := h.NewTenant(t)

		// Action
		res := getSource(t, other.Admin, src.ID)

		// Assert
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, notFoundMessage(src.ID), apierr.Message(res.Body))
	})

	t.Run("should refuse a PAM member who is not an admin", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		member := newPamMember(t, e.tn)

		// Action
		res := getSource(t, member, src.ID)

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, adminRequiredMessage, apierr.Message(res.Body))
	})
}

func TestPamDiscovery_ListSources(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list only the tenant's own sources", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		other := newEnv(t, h, false)
		other.newSource(t)

		// Action
		got := sourceIDs(t, e.tn.Admin)

		// Assert
		require.Equal(t, []uuid.UUID{src.ID}, got)
	})

	t.Run("should list only the sources whose name matches the search", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		want := e.newSource(t)
		e.newSource(t)

		// Action
		res, err := e.tn.Admin.API.ListPamDiscoverySourcesWithResponse(t.Context(), &api.ListPamDiscoverySourcesParams{Search: new(want.Name)})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "listing returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.Sources, 1)
		require.Equal(t, want.ID, res.JSON200.Sources[0].Id)
	})

	t.Run("should refuse a PAM member who is not an admin", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		e.newSource(t)
		member := newPamMember(t, e.tn)

		// Action
		res, err := member.API.ListPamDiscoverySourcesWithResponse(t.Context(), nil)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, adminRequiredMessage, apierr.Message(res.Body))
	})
}

func TestPamDiscovery_UpdateSource(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should save a new name and schedule and keep the rest", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		name := "renamed-" + id.Short()

		// Action
		res, err := e.tn.Admin.API.UpdatePostgresPamDiscoverySourceWithBodyWithResponse(t.Context(), src.ID, "application/json",
			pam.JSONBody(t, map[string]any{"name": name, "schedule": "weekly"}))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "updating: %s", apierr.Body(res.Body))
		got := getSource(t, e.tn.Admin, src.ID).JSON200.Source
		require.Equal(t, name, got.Name)
		require.Equal(t, "weekly", *got.Schedule)
		require.Equal(t, e.gw.ID, *got.GatewayId)
		require.Equal(t, e.cred.ID, got.CredentialAccountId)
	})

	t.Run("should refuse and keep the original when renamed to another source's name", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		first := e.newSource(t)
		second := e.newSource(t)

		// Action
		res, err := e.tn.Admin.API.UpdatePostgresPamDiscoverySourceWithBodyWithResponse(t.Context(), second.ID, "application/json",
			pam.JSONBody(t, map[string]any{"name": first.Name}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, `A discovery source named "`+first.Name+`" already exists`, apierr.Message(res.Body))
		require.Equal(t, second.Name, getSource(t, e.tn.Admin, second.ID).JSON200.Source.Name)
	})

	t.Run("should refuse an update to a source another tenant owns and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.UpdatePostgresPamDiscoverySourceWithBodyWithResponse(t.Context(), src.ID, "application/json",
			pam.JSONBody(t, map[string]any{"name": "taken-" + id.Short()}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, notFoundMessage(src.ID), apierr.Message(res.Body))
		require.Equal(t, src.Name, getSource(t, e.tn.Admin, src.ID).JSON200.Source.Name)
	})

	t.Run("should refuse a PAM member who is not an admin and keep the source", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		member := newPamMember(t, e.tn)

		// Action
		res, err := member.API.UpdatePostgresPamDiscoverySourceWithBodyWithResponse(t.Context(), src.ID, "application/json",
			pam.JSONBody(t, map[string]any{"name": "taken-" + id.Short()}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, adminRequiredMessage, apierr.Message(res.Body))
		require.Equal(t, src.Name, getSource(t, e.tn.Admin, src.ID).JSON200.Source.Name)
	})
}

func TestPamDiscovery_DeleteSource(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should remove the source so it can no longer be read", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)

		// Action
		res, err := e.tn.Admin.API.DeletePostgresPamDiscoverySourceWithResponse(t.Context(), src.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting: %s", apierr.Body(res.Body))
		require.Equal(t, http.StatusNotFound, getSource(t, e.tn.Admin, src.ID).StatusCode())
		require.Empty(t, sourceIDs(t, e.tn.Admin))
	})

	t.Run("should refuse to delete a source another tenant owns and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.DeletePostgresPamDiscoverySourceWithResponse(t.Context(), src.ID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, notFoundMessage(src.ID), apierr.Message(res.Body))
		require.Equal(t, []uuid.UUID{src.ID}, sourceIDs(t, e.tn.Admin))
	})

	t.Run("should refuse a PAM member who is not an admin and keep the source", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)
		member := newPamMember(t, e.tn)

		// Action
		res, err := member.API.DeletePostgresPamDiscoverySourceWithResponse(t.Context(), src.ID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, adminRequiredMessage, apierr.Message(res.Body))
		require.Equal(t, []uuid.UUID{src.ID}, sourceIDs(t, e.tn.Admin))
	})
}
