package offline_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/smtp"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"github.com/stretchr/testify/require"
)

func TestSelfHostedAdmin_CreateOrganization(t *testing.T) {
	h := harness.From(t)

	t.Run("should create the org, invite a new address by mail and add an existing user as an accepted admin", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		name := "created-" + id.Short()
		newcomer := tn.Email("newcomer")

		// Action
		res, err := h.InstanceAdmin(t).API.CreateAdminOrganizationWithResponse(t.Context(), api.CreateAdminOrganizationJSONRequestBody{
			Name:              name,
			InviteAdminEmails: []openapi_types.Email{openapi_types.Email(newcomer), openapi_types.Email(tn.Admin.Email)},
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		tn.Mail(t).Expect(t, newcomer, smtp.Subject("Infisical organization invitation"))
		tn.Mail(t).Expect(t, tn.Admin.Email, smtp.Subject("You've been added to an Infisical organization"))
		require.Equal(t, map[string]string{newcomer: "admin invited", tn.Admin.Email: "admin accepted"}, adminOrgMembers(t, h, name))
	})

	t.Run("should refuse a disposable address and create no org", func(t *testing.T) {
		// Setup
		name := "disposable-" + id.Short()

		// Action
		res, err := h.InstanceAdmin(t).API.CreateAdminOrganizationWithResponse(t.Context(), api.CreateAdminOrganizationJSONRequestBody{
			Name:              name,
			InviteAdminEmails: []openapi_types.Email{"someone@mailinator.com"},
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "Disposable emails are not allowed", apierr.Message(res.Body))
		require.Nil(t, adminOrgMembers(t, h, name))
	})
}

func TestSelfHostedAdmin_EncryptionStrategy(t *testing.T) {
	h := harness.From(t)

	t.Run("should refuse the strategy that is already enabled", func(t *testing.T) {
		// Setup
		admin := h.InstanceAdmin(t)

		// Action
		res, err := admin.API.UpdateAdminEncryptionStrategyWithResponse(t.Context(), api.UpdateAdminEncryptionStrategyJSONRequestBody{
			Strategy: api.UpdateAdminEncryptionStrategyJSONBodyStrategySOFTWARE,
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "The selected encryption strategy is already enabled", apierr.Message(res.Body))
	})
}

// adminOrgMembers maps each member's email to "<role> <status>" for the org with this exact name as the instance
// admin lists it, or nil when there is no such org.
func adminOrgMembers(t *testing.T, h *harness.Stack, name string) map[string]string {
	t.Helper()
	res, err := h.InstanceAdmin(t).API.ListAdminOrganizationsWithResponse(t.Context(), &api.ListAdminOrganizationsParams{SearchTerm: &name})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
	var body struct {
		Organizations []struct {
			Name    string `json:"name"`
			Members []struct {
				User struct {
					Email string `json:"email"`
				} `json:"user"`
				Role   string `json:"role"`
				Status string `json:"status"`
			} `json:"members"`
		} `json:"organizations"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	for _, o := range body.Organizations {
		if o.Name != name {
			continue
		}
		out := map[string]string{}
		for _, m := range o.Members {
			out[m.User.Email] = m.Role + " " + m.Status
		}
		return out
	}
	return nil
}
