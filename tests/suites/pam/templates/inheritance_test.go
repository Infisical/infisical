package templates_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func TestPamTemplate_Inheritance(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should give an account its template's policies and settings", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn),
			pam.WithPolicies(map[string]any{"require-reason": true}),
			pam.WithSettings(map[string]any{"recordingEnabled": false}))

		// Action
		acct := pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), pam.NewFolder(t, tn), tmpl)

		// Assert
		got := accountTemplate(t, tn, acct.ID)
		require.Equal(t, tmpl.ID, got.TemplateID)
		require.Equal(t, map[string]any{"require-reason": true}, got.TemplatePolicies)
		require.Equal(t, false, got.TemplateSettings["recordingEnabled"])
	})

	t.Run("should carry a policy change to the accounts already on the template", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn), pam.WithPolicies(map[string]any{"require-reason": false}))
		acct := pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), pam.NewFolder(t, tn), tmpl)

		// Action
		res := updateTemplate(t, tn.Admin, tmpl.ID, map[string]any{"policies": map[string]any{"require-reason": true, "max-session-duration": 900}})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, map[string]any{"require-reason": true, "max-session-duration": float64(900)},
			accountTemplate(t, tn, acct.ID).TemplatePolicies)
	})

	t.Run("should carry a settings change to the accounts already on the template", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))
		acct := pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), pam.NewFolder(t, tn), tmpl)

		// Action
		res := updateTemplate(t, tn.Admin, tmpl.ID, map[string]any{"settings": map[string]any{
			"recordingEnabled": false, "sessionLogMaskingPatterns": "secret-[0-9]+",
		}})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		got := accountTemplate(t, tn, acct.ID).TemplateSettings
		require.Equal(t, false, got["recordingEnabled"])
		require.Equal(t, "secret-[0-9]+", got["sessionLogMaskingPatterns"])
	})

	t.Run("should count the accounts on a template in the list and the detail", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewOfflineGateway(t, tn)
		used, unused := pam.NewTemplate(t, tn, gw), pam.NewTemplate(t, tn, gw)
		target, folder := fixture.OpenPostgresTarget(t, tn), pam.NewFolder(t, tn)
		pam.NewAccount(t, tn, target, folder, used)
		pam.NewAccount(t, tn, target, folder, used)

		// Action
		res, err := tn.Admin.API.ListPamAccountTemplatesWithResponse(t.Context(), nil)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		counts := map[string]float32{}
		for _, tmpl := range res.JSON200.Templates {
			counts[tmpl.Name] = tmpl.AccountCount
		}
		require.Equal(t, float32(2), counts[used.Name])
		require.Contains(t, counts, unused.Name)
		require.Zero(t, counts[unused.Name])
		require.Equal(t, 2, getTemplate(t, tn.Admin, used.ID).AccountCount)
	})
}
