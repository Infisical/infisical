package auditlog_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

func TestAuditLog_Count(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should return how many events the export returns", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		createGroup(t, tn.Admin, "g-"+id.Short())
		start := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)
		eventType := "create-group"
		f := filter{EventType: &eventType, StartDate: &start, Limit: new(float32(1000))}
		waitForEvents(t, tn.Admin, f, 1)
		listed := events(t, tn.Admin, f)

		// Action
		res, err := tn.Admin.API.CountOrganizationAuditLogsWithResponse(t.Context(), &api.CountOrganizationAuditLogsParams{
			EventType: &eventType,
			StartDate: &start,
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.NotNil(t, res.JSON200)
		require.Equal(t, float32(len(listed)), res.JSON200.Count)
		require.False(t, res.JSON200.Truncated)
	})

	t.Run("should refuse a member without audit-log read", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		fixture.NewOrgRole(t, tn, "no-audit", fixture.Permission{Subject: "settings", Action: []string{"read"}})
		member := tn.NewMachineIdentity(t, harness.OrgRole("no-audit"))
		groupID := createGroup(t, tn.Admin, "g-"+id.Short())
		waitForEvents(t, tn.Admin, filter{EventType: new("create-group")}, 1)

		// Action
		res, err := member.API.CountOrganizationAuditLogsWithResponse(t.Context(), &api.CountOrganizationAuditLogsParams{
			EventType: new("create-group"),
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.NotContains(t, string(res.Body), groupID)
	})
}
