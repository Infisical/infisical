package templates_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

const notProductAdmin = "Only PAM product admins can perform this action"

func TestPamTemplate_Permissions(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a PAM member creating a template and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		member := pamMember(t, tn, api.AddPamProductIdentityMemberJSONBodyRoleMember)

		// Action
		res := createTemplate(t, member, map[string]any{"name": templateName(), "type": "postgres"})

		// Assert
		pam.RequireStatus(t, http.StatusForbidden, res)
		require.Equal(t, notProductAdmin, apierr.Message(res.Body))
		require.Empty(t, templateNames(t, tn.Admin, nil))
	})

	t.Run("should refuse a PAM member updating a template and leave it unchanged", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))
		member := pamMember(t, tn, api.AddPamProductIdentityMemberJSONBodyRoleMember)

		// Action
		res := updateTemplate(t, member, tmpl.ID, map[string]any{"policies": map[string]any{"require-mfa": false}})

		// Assert
		pam.RequireStatus(t, http.StatusForbidden, res)
		require.Equal(t, notProductAdmin, apierr.Message(res.Body))
		require.NotContains(t, getTemplate(t, tn.Admin, tmpl.ID).Policies, "require-mfa")
	})

	t.Run("should refuse a PAM member deleting a template and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))
		member := pamMember(t, tn, api.AddPamProductIdentityMemberJSONBodyRoleMember)

		// Action
		res, err := member.API.DeletePamAccountTemplateWithResponse(t.Context(), tmpl.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
		require.Equal(t, notProductAdmin, apierr.Message(res.Body))
		require.Equal(t, []string{tmpl.Name}, templateNames(t, tn.Admin, nil))
	})

	t.Run("should let a PAM member read the templates", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))
		member := pamMember(t, tn, api.AddPamProductIdentityMemberJSONBodyRoleMember)

		// Action
		names := templateNames(t, member, nil)

		// Assert
		require.Equal(t, []string{tmpl.Name}, names)
		require.Equal(t, tmpl.Name, getTemplate(t, member, tmpl.ID).Name)
	})

	t.Run("should let a PAM admin who is not an organization admin create a template", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		admin := pamMember(t, tn, api.AddPamProductIdentityMemberJSONBodyRoleAdmin)

		// Action
		res := createTemplate(t, admin, map[string]any{"name": templateName(), "type": "postgres"})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []string{res.JSON200.Template.Name}, templateNames(t, tn.Admin, nil))
	})

	t.Run("should refuse an organization member outside PAM listing the templates", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))
		outsider := tn.NewMachineIdentity(t)

		// Action
		res, err := outsider.API.ListPamAccountTemplatesWithResponse(t.Context(), nil)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusForbidden, res)
	})
}
