package templates_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamTemplate_Update(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should change only the fields sent", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewOfflineGateway(t, tn)
		tmpl := pam.NewTemplate(t, tn, gw, pam.WithPolicies(map[string]any{"require-reason": true}))
		renamed := templateName()

		// Action
		res := updateTemplate(t, tn.Admin, tmpl.ID, map[string]any{"name": renamed, "description": "updated"})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		got := getTemplate(t, tn.Admin, tmpl.ID)
		require.Equal(t, renamed, got.Name)
		require.Equal(t, "updated", *got.Description)
		require.Equal(t, gw.ID, *got.GatewayID)
		require.Equal(t, map[string]any{"require-reason": true}, got.Policies)
	})

	t.Run("should replace the policies with the ones sent", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn), pam.WithPolicies(map[string]any{"require-reason": true}))

		// Action
		res := updateTemplate(t, tn.Admin, tmpl.ID, map[string]any{"policies": map[string]any{"require-mfa": true}})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[string]any{"require-mfa": true}, getTemplate(t, tn.Admin, tmpl.ID).Policies)
	})

	t.Run("should keep the account type when an update names another type", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))

		// Action
		res := updateTemplate(t, tn.Admin, tmpl.ID, map[string]any{"type": "ssh", "description": "still postgres"})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		got := getTemplate(t, tn.Admin, tmpl.ID)
		require.Equal(t, "postgres", got.Type)
		require.Equal(t, "still postgres", *got.Description)
	})

	t.Run("should judge policies by the template's own type", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn), pam.WithPolicies(map[string]any{"require-reason": true}))

		// Action
		res := updateTemplate(t, tn.Admin, tmpl.ID, map[string]any{"policies": map[string]any{"command-blocking": "^DROP"}})

		// Assert
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Contains(t, apierr.Message(res.Body), "Policy 'command-blocking' does not apply to account type 'postgres'")
		require.Equal(t, map[string]any{"require-reason": true}, getTemplate(t, tn.Admin, tmpl.ID).Policies)
	})

	t.Run("should detach the gateway when it is set to null", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))

		// Action
		res := updateTemplate(t, tn.Admin, tmpl.ID, map[string]any{"gatewayId": nil})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Nil(t, getTemplate(t, tn.Admin, tmpl.ID).GatewayID)
	})

	t.Run("should refuse a gateway of another organization and keep the original", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw := pam.NewOfflineGateway(t, tn)
		tmpl := pam.NewTemplate(t, tn, gw)
		foreign := pam.NewOfflineGateway(t, other)

		// Action
		res := updateTemplate(t, tn.Admin, tmpl.ID, map[string]any{"gatewayId": foreign.ID})

		// Assert
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, "Gateway not found in your organization", apierr.Message(res.Body))
		require.Equal(t, gw.ID, *getTemplate(t, tn.Admin, tmpl.ID).GatewayID)
	})

	t.Run("should refuse a gateway pool of another organization and keep the original", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))
		foreign := newPool(t, other)

		// Action
		res := updateTemplate(t, tn.Admin, tmpl.ID, map[string]any{"gatewayPoolId": foreign})

		// Assert
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, fmt.Sprintf("Gateway pool with ID %s not found", foreign), apierr.Message(res.Body))
		require.Nil(t, getTemplate(t, tn.Admin, tmpl.ID).GatewayPoolID)
	})

	t.Run("should refuse a rename onto another template's name and keep both", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewOfflineGateway(t, tn)
		taken, tmpl := pam.NewTemplate(t, tn, gw), pam.NewTemplate(t, tn, gw)

		// Action
		res := updateTemplate(t, tn.Admin, tmpl.ID, map[string]any{"name": taken.Name})

		// Assert
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Equal(t, fmt.Sprintf("An account template named %q already exists in this project", taken.Name), apierr.Message(res.Body))
		require.Equal(t, tmpl.Name, getTemplate(t, tn.Admin, tmpl.ID).Name)
		require.Equal(t, taken.Name, getTemplate(t, tn.Admin, taken.ID).Name)
	})

	t.Run("should answer not found for another organization's template and leave it unchanged", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		theirs := pam.NewTemplate(t, other, pam.NewOfflineGateway(t, other))

		// Action
		res := updateTemplate(t, tn.Admin, theirs.ID, map[string]any{"description": "hijacked"})

		// Assert
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, fmt.Sprintf("Account template with ID '%s' not found", theirs.ID), apierr.Message(res.Body))
		require.Nil(t, getTemplate(t, other.Admin, theirs.ID).Description)
	})
}

func TestPamTemplate_Delete(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should remove a template no account uses", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))

		// Action
		res, err := tn.Admin.API.DeletePamAccountTemplateWithResponse(t.Context(), tmpl.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		got, err := tn.Admin.API.GetPamAccountTemplateByIdWithResponse(t.Context(), tmpl.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, got)
		require.Empty(t, templateNames(t, tn.Admin, nil))
	})

	t.Run("should refuse and keep the template while an account uses it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))
		pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), pam.NewFolder(t, tn), tmpl)

		// Action
		res, err := tn.Admin.API.DeletePamAccountTemplateWithResponse(t.Context(), tmpl.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Equal(t, fmt.Sprintf("Cannot delete template %q because 1 account(s) still reference it", tmpl.Name), apierr.Message(res.Body))
		require.Equal(t, 1, getTemplate(t, tn.Admin, tmpl.ID).AccountCount)
	})

	t.Run("should remove the template once its last account is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))
		acct := pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), pam.NewFolder(t, tn), tmpl)
		gone, err := tn.Admin.API.DeletePostgresPamAccountWithResponse(t.Context(), acct.ID)
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, gone)

		// Action
		res, err := tn.Admin.API.DeletePamAccountTemplateWithResponse(t.Context(), tmpl.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		require.Empty(t, templateNames(t, tn.Admin, nil))
	})

	t.Run("should answer not found for another organization's template and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		theirs := pam.NewTemplate(t, other, pam.NewOfflineGateway(t, other))

		// Action
		res, err := tn.Admin.API.DeletePamAccountTemplateWithResponse(t.Context(), theirs.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, fmt.Sprintf("Account template with ID '%s' not found", theirs.ID), apierr.Message(res.Body))
		require.Equal(t, []string{theirs.Name}, templateNames(t, other.Admin, nil))
	})
}
