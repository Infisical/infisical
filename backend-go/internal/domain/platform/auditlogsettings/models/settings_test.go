package models_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
)

func setting(class auditlog.EventClass, isEnabled bool) models.ClassSetting {
	return models.ClassSetting{EventClass: class, IsEnabled: isEnabled}
}

func TestNewOverrides(t *testing.T) {
	both := []models.ClassSetting{setting(auditlog.EventClassAuthentication, false), setting(auditlog.EventClassAuthorization, true)}

	overrides, err := models.NewOverrides(both, true)
	require.NoError(t, err)
	require.Equal(t, auditlog.EventClassSwitches{Authentication: false, Authorization: true}, overrides.Switches())
	require.True(t, overrides.IsEnabled(auditlog.EventClassManagement), "management is always recorded")
	require.True(t, overrides.IsEnabled(auditlog.EventClassDataAccess), "data access is always recorded")
	require.Len(t, overrides.Settings(), len(auditlog.EventClasses))
	require.Len(t, overrides.Configurable(), 2)

	for name, tc := range map[string]struct {
		settings []models.ClassSetting
		usesNew  bool
		message  string
	}{
		"an always-recorded class": {
			settings: append([]models.ClassSetting{setting(auditlog.EventClassManagement, false)}, both...), usesNew: true,
			message: "Event class 'management' is always recorded and cannot be changed",
		},
		"a class twice": {
			settings: append([]models.ClassSetting{setting(auditlog.EventClassAuthentication, true)}, both...), usesNew: true,
			message: "Event class 'authentication' appears more than once",
		},
		"a missing class": {
			settings: both[:1], usesNew: true,
			message: "Every event class except management and data-access must be included. Missing: authorization",
		},
		"authorization on the legacy privilege system": {
			settings: both, usesNew: false,
			message: "Permission denials are only recorded for organizations on the new privilege system. Upgrade the privilege system under Access Control before turning on the authorization class.",
		},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := models.NewOverrides(tc.settings, tc.usesNew)
			require.EqualError(t, err, tc.message)
		})
	}
}

func TestRestoreOverrides_DefaultsAndUnknownClasses(t *testing.T) {
	overrides := models.RestoreOverrides(map[auditlog.EventClass]bool{"from-a-newer-build": true})
	require.Empty(t, overrides.Saved())
	require.Equal(t, auditlog.EventClassSwitches{Authentication: true, Authorization: false}, overrides.Switches())
}
