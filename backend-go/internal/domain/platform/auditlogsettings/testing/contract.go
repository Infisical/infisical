package auditlogsettingstest

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/models"
	"github.com/infisical/api/internal/domain/platform/auditlogsettings/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
)

// Fixtures create the rows of other units the store reads.
type Fixtures struct {
	// NewOrganization returns the id of a new organization.
	NewOrganization func(t *testing.T, usesNewPrivilegeSystem bool) string
	// NewProject returns the id of a new project named name in the organization.
	NewProject func(t *testing.T, orgID, name string) string
}

func overrides(t *testing.T, authentication, authorization bool) models.Overrides {
	t.Helper()
	built, err := models.NewOverrides([]models.ClassSetting{
		{EventClass: auditlog.EventClassAuthentication, IsEnabled: authentication},
		{EventClass: auditlog.EventClassAuthorization, IsEnabled: authorization},
	}, true)
	require.NoError(t, err)
	return built
}

// RunStoreContract is the behavior every settings store has. The Postgres store reads from a
// replica, which in tests is the primary.
func RunStoreContract(t *testing.T, s store.Store, fixtures Fixtures) {
	ctx := context.Background()

	t.Run("a scope with nothing saved has the default switches", func(t *testing.T) {
		orgID := fixtures.NewOrganization(t, false)
		found, err := s.FindOverrides(ctx, models.Scope{OrgID: orgID})
		require.NoError(t, err)
		require.Empty(t, found.Saved())
		require.Equal(t, auditlog.EventClassSwitches{Authentication: true, Authorization: false}, found.Switches())
	})

	t.Run("replacing saves the configurable classes of one scope only", func(t *testing.T) {
		orgID := fixtures.NewOrganization(t, true)
		projectID := fixtures.NewProject(t, orgID, "payments")
		orgScope, projectScope := models.Scope{OrgID: orgID}, models.Scope{OrgID: orgID, ProjectID: projectID}

		require.NoError(t, s.ReplaceOverrides(ctx, orgScope, overrides(t, false, true)))

		found, err := s.FindOverrides(ctx, orgScope)
		require.NoError(t, err)
		require.Equal(t, map[auditlog.EventClass]bool{
			auditlog.EventClassAuthentication: false, auditlog.EventClassAuthorization: true,
		}, found.Saved())
		ofProject, err := s.FindOverrides(ctx, projectScope)
		require.NoError(t, err)
		require.Empty(t, ofProject.Saved(), "the organization's switches are not the project's")

		require.NoError(t, s.ReplaceOverrides(ctx, projectScope, overrides(t, true, false)))
		require.NoError(t, s.ReplaceOverrides(ctx, orgScope, overrides(t, true, true)))

		found, err = s.FindOverrides(ctx, orgScope)
		require.NoError(t, err)
		require.Equal(t, auditlog.EventClassSwitches{Authentication: true, Authorization: true}, found.Switches())
		ofProject, err = s.FindOverrides(ctx, projectScope)
		require.NoError(t, err)
		require.Equal(t, auditlog.EventClassSwitches{Authentication: true, Authorization: false}, ofProject.Switches())
	})

	t.Run("finds an organization's privilege system, and nothing for an unknown one", func(t *testing.T) {
		legacy, upgraded := fixtures.NewOrganization(t, false), fixtures.NewOrganization(t, true)

		org, err := s.FindOrganization(ctx, legacy)
		require.NoError(t, err)
		require.Equal(t, &store.Organization{UsesNewPrivilegeSystem: false}, org)
		org, err = s.FindOrganization(ctx, upgraded)
		require.NoError(t, err)
		require.Equal(t, &store.Organization{UsesNewPrivilegeSystem: true}, org)
		org, err = s.FindOrganization(ctx, uuid.NewString())
		require.NoError(t, err)
		require.Nil(t, org)
	})

	t.Run("finds a project and sets its retention", func(t *testing.T) {
		orgID := fixtures.NewOrganization(t, false)
		projectID := fixtures.NewProject(t, orgID, "payments")

		project, err := s.FindProject(ctx, projectID)
		require.NoError(t, err)
		require.Equal(t, &store.Project{OrgID: orgID, Name: "payments"}, project)

		days := 30
		require.NoError(t, s.SetProjectRetention(ctx, projectID, &days))
		project, err = s.FindProject(ctx, projectID)
		require.NoError(t, err)
		require.Equal(t, &days, project.AuditLogsRetentionDays)

		require.NoError(t, s.SetProjectRetention(ctx, projectID, nil))
		project, err = s.FindProject(ctx, projectID)
		require.NoError(t, err)
		require.Nil(t, project.AuditLogsRetentionDays)

		missing, err := s.FindProject(ctx, uuid.NewString())
		require.NoError(t, err)
		require.Nil(t, missing)
		require.NoError(t, s.SetProjectRetention(ctx, uuid.NewString(), &days), "an unknown project is not an error")
	})
}
