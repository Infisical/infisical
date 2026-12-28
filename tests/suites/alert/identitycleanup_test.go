package alert_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/webhook"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestAlert_IdentityCleanup(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	deletes := []struct {
		route  string
		delete func(*testing.T, *harness.Tenant, uuid.UUID) (int, []byte)
	}{
		{"the identity route", func(t *testing.T, tn *harness.Tenant, identityID uuid.UUID) (int, []byte) {
			res, err := tn.Admin.API.DeleteMachineIdentityWithResponse(t.Context(), identityID.String())
			require.NoError(t, err)
			return res.StatusCode(), res.Body
		}},
		{"the organization identity route", func(t *testing.T, tn *harness.Tenant, identityID uuid.UUID) (int, []byte) {
			res, err := tn.Admin.API.DeleteOrganizationMachineIdentityWithResponse(t.Context(), identityID.String())
			require.NoError(t, err)
			return res.StatusCode(), res.Body
		}},
	}
	for _, d := range deletes {
		t.Run("should delete an identity's alert when the identity is deleted through "+d.route, func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			bot := tn.NewMachineIdentity(t, harness.OrgRole("admin"))
			alertID := newExpiryAlert(t, tn, bot.ID, "")

			// Action
			status, body := d.delete(t, tn, bot.ID)

			// Assert
			require.Equalf(t, http.StatusOK, status, "deleting the identity: %s", apierr.Body(body))
			require.Equal(t, http.StatusNotFound, alertStatus(t, tn, alertID))
		})
	}

	t.Run("should delete the project alert and keep the org alert when the identity leaves the project", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		bot := tn.NewMachineIdentity(t, harness.OrgRole("admin"))
		proj.Grant(t, bot, "admin")
		orgAlert := newExpiryAlert(t, tn, bot.ID, "")
		projectAlert := newExpiryAlert(t, tn, bot.ID, proj.ID)

		// Action
		res, err := tn.Admin.API.DeleteProjectIdentityMembershipWithResponse(t.Context(), proj.ID, bot.ID.String())

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "removing the identity from the project: %s", apierr.Body(res.Body))
		require.Equal(t, http.StatusNotFound, alertStatus(t, tn, projectAlert))
		require.Equal(t, http.StatusOK, alertStatus(t, tn, orgAlert))
	})

	t.Run("should delete a project identity's alert when the project deletes the identity", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		bot := proj.NewMachineIdentity(t, fixture.WithRoles("admin"))
		alertID := newExpiryAlert(t, tn, bot.ID, proj.ID)

		// Action
		res, err := tn.Admin.API.DeleteProjectMachineIdentityWithResponse(t.Context(), proj.ID, bot.ID.String())

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting the project identity: %s", apierr.Body(res.Body))
		require.Equal(t, http.StatusNotFound, alertStatus(t, tn, alertID))
	})
}

// newExpiryAlert watches an identity's credential expiry, in a project when projectID is
// set and at the org level otherwise.
func newExpiryAlert(t *testing.T, tn *harness.Tenant, identityID uuid.UUID, projectID string) uuid.UUID {
	t.Helper()
	sink := fixture.NewWebhookSink(t, tn, webhook.Service)
	return newAlert(t, tn.Admin, alertBody{
		Name: "expiry-" + id.Short(), ResourceType: identityAuthentication, ResourceID: identityID.String(),
		ProjectID: projectID, EventType: authExpiry, Condition: map[string]any{"alertBefore": "30d"},
		Channels: []channel{webhookChannel(sink.URL)},
	})
}

func alertStatus(t *testing.T, tn *harness.Tenant, alertID uuid.UUID) int {
	t.Helper()
	res, err := tn.Admin.API.GetAlertByIdWithResponse(t.Context(), alertID)
	require.NoError(t, err)
	return res.StatusCode()
}
