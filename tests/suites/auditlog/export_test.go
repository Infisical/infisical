package auditlog_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

func exportLogs(t *testing.T, actor *harness.Principal, params api.ExportOrganizationAuditLogsParams) *api.ExportOrganizationAuditLogsResponse {
	t.Helper()
	if params.StartDate == nil {
		params.StartDate = new(time.Now().UTC().Add(-time.Hour).Truncate(time.Second))
	}
	res, err := actor.API.ExportOrganizationAuditLogsWithResponse(t.Context(), &params)
	require.NoError(t, err)
	return res
}

func TestAuditLog_Export(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should download only the events matching the filters as JSON, with their count in a header", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "dev", "EXPORTED", "v")
		secretmanager.CreateSecret(t, proj, "dev", "LEFT_OUT", "v")
		waitForEvents(t, tn.Admin, filter{EventType: new("create-secret"), ProjectId: &proj.ID}, 2)

		// Action
		res := exportLogs(t, tn.Admin, api.ExportOrganizationAuditLogsParams{
			ProjectId: &proj.ID,
			EventType: new("create-secret"),
			SecretKey: new("EXPORTED"),
		})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.NotNil(t, res.JSON200)
		require.Len(t, *res.JSON200, 1)
		require.Equal(t, "EXPORTED", (*res.JSON200)[0]["event"].(map[string]any)["metadata"].(map[string]any)["secretKey"])
		require.Equal(t, "1", res.HTTPResponse.Header.Get("X-Audit-Log-Export-Count"))
		require.Equal(t, "false", res.HTTPResponse.Header.Get("X-Audit-Log-Export-Truncated"))
		require.Regexp(t, `^attachment; filename="audit-logs-\d{4}-\d{2}-\d{2}\.json"$`, res.HTTPResponse.Header.Get("Content-Disposition"))
	})

	t.Run("should download the events as CSV, one row per event under a header row", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		createGroup(t, tn.Admin, "g-"+id.Short())
		createGroup(t, tn.Admin, "g-"+id.Short())
		listed := waitForEvents(t, tn.Admin, filter{EventType: new("create-group")}, 2)

		// Action
		res := exportLogs(t, tn.Admin, api.ExportOrganizationAuditLogsParams{
			EventType: new("create-group"),
			Format:    new(api.ExportOrganizationAuditLogsParamsFormatCsv),
		})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Contains(t, res.HTTPResponse.Header.Get("Content-Type"), "text/csv")
		lines := strings.Split(strings.TrimSpace(string(res.Body)), "\n")
		require.Len(t, lines, 3)
		require.True(t, strings.HasPrefix(lines[0], "id,createdAt,orgId,projectId,projectName,eventType"), lines[0])
		require.ElementsMatch(t, ids(listed), []string{strings.Split(lines[1], ",")[0], strings.Split(lines[2], ",")[0]})
	})

	t.Run("should record the export with its format, count and filters", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "dev", "EXPORTED", "v")
		waitForEvents(t, tn.Admin, filter{EventType: new("create-secret"), ProjectId: &proj.ID}, 1)
		res := exportLogs(t, tn.Admin, api.ExportOrganizationAuditLogsParams{
			ProjectId: &proj.ID,
			EventType: new("create-secret"),
			SecretKey: new("EXPORTED"),
		})
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))

		// Action + Assert
		recorded := waitForEvent(t, tn.Admin, "export-audit-logs", func(entry) bool { return true })
		require.Equal(t, proj.ID, recorded.ProjectID)
		require.Subset(t, recorded.Metadata, map[string]any{
			"format":        "json",
			"exportedCount": float64(1),
			"truncated":     false,
			"completed":     true,
			"filters":       map[string]any{"eventType": []any{"create-secret"}, "secretKey": "EXPORTED"},
		})
	})

	t.Run("should let a project admin export that project's events but not the org's or another project's", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		other := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		admin := tn.NewUser(t, harness.OrgRole("no-access"))
		proj.Grant(t, admin, "admin")
		secretmanager.CreateSecret(t, other, "dev", "OTHER_PROJECT", "v")
		waitForEvents(t, tn.Admin, filter{EventType: new("create-secret"), ProjectId: &other.ID}, 1)

		// Action
		own := exportLogs(t, admin, api.ExportOrganizationAuditLogsParams{ProjectId: &proj.ID})
		orgWide := exportLogs(t, admin, api.ExportOrganizationAuditLogsParams{})
		otherProject := exportLogs(t, admin, api.ExportOrganizationAuditLogsParams{ProjectId: &other.ID})

		// Assert
		require.Equalf(t, http.StatusOK, own.StatusCode(), "%s", apierr.Body(own.Body))
		require.Equalf(t, http.StatusForbidden, orgWide.StatusCode(), "%s", apierr.Body(orgWide.Body))
		require.Equalf(t, http.StatusForbidden, otherProject.StatusCode(), "%s", apierr.Body(otherProject.Body))
		require.NotContains(t, string(otherProject.Body), "OTHER_PROJECT")
	})

	t.Run("should let a machine identity with org audit-log read export", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		identity := tn.NewMachineIdentity(t, harness.OrgRole("member"))
		createGroup(t, tn.Admin, "g-"+id.Short())
		waitForEvents(t, tn.Admin, filter{EventType: new("create-group")}, 1)

		// Action
		res := exportLogs(t, identity, api.ExportOrganizationAuditLogsParams{EventType: new("create-group")})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.NotNil(t, res.JSON200)
		require.Len(t, *res.JSON200, 1)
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
		res := exportLogs(t, member, api.ExportOrganizationAuditLogsParams{EventType: new("create-group")})

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.NotContains(t, string(res.Body), groupID)
	})

	t.Run("should refuse another org's project", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		other := h.NewTenant(t)
		theirs := fixture.NewProject(t, other, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, theirs, "dev", "THEIRS", "v")
		waitForEvents(t, other.Admin, filter{EventType: new("create-secret"), ProjectId: &theirs.ID}, 1)

		// Action
		res := exportLogs(t, tn.Admin, api.ExportOrganizationAuditLogsParams{ProjectId: &theirs.ID})

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t, "This project does not belong to your selected organization.", apierr.Message(res.Body))
		require.NotContains(t, string(res.Body), "THEIRS")
	})

	t.Run("should refuse when the plan does not include audit logs", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t, harness.WithPlan(license.Enterprise().Without(license.AuditLogs)))

		// Action
		res := exportLogs(t, tn.Admin, api.ExportOrganizationAuditLogsParams{})

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t,
			"Failed to export audit logs due to plan restriction. Upgrade your plan to export audit logs.",
			apierr.Message(res.Body))
	})
}
