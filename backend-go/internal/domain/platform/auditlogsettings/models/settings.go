// Package models holds an organization's audit log recording settings.
// Spec: backend/src/domains/platform/audit-log-storage/ee/models/{event-class-overrides,audit-log-settings}.ts.
//
// The table has one row per (scope, event class), but nothing ever reads or writes a single row: a
// scope's switches are always saved together and read together. So the model is the whole set for
// one scope (Overrides), not a row. A scope with no rows is a valid, empty set that falls back to
// each class's default.
package models

import (
	"slices"
	"strings"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/errutil"
)

// Scope is what a set of switches applies to: an organization, or one project in it.
type Scope struct {
	OrgID string
	// ProjectID is empty for the organization's own switches.
	ProjectID string
}

// ClassSetting is one event class and whether it is recorded.
type ClassSetting struct {
	EventClass auditlog.EventClass
	IsEnabled  bool
}

// Overrides are the switches saved for one scope.
type Overrides struct {
	enabled map[auditlog.EventClass]bool
}

// RestoreOverrides rebuilds saved switches. Classes this build does not know are ignored.
func RestoreOverrides(saved map[auditlog.EventClass]bool) Overrides {
	enabled := make(map[auditlog.EventClass]bool, len(saved))
	for class, isEnabled := range saved {
		if class.IsKnown() {
			enabled[class] = isEnabled
		}
	}
	return Overrides{enabled: enabled}
}

// NewOverrides validates an update: it must name every configurable class exactly once and no
// always-recorded class, and authorization can only be turned on for organizations on the new
// privilege system, the only ones whose denials are recorded.
func NewOverrides(settings []ClassSetting, orgUsesNewPrivilegeSystem bool) (Overrides, error) {
	for _, setting := range settings {
		if setting.EventClass.IsAlwaysRecorded() {
			return Overrides{}, errutil.BadRequest("Event class '%s' is always recorded and cannot be changed", setting.EventClass)
		}
	}
	enabled := make(map[auditlog.EventClass]bool, len(settings))
	for _, setting := range settings {
		if _, seen := enabled[setting.EventClass]; seen {
			return Overrides{}, errutil.BadRequest("Event class '%s' appears more than once", setting.EventClass)
		}
		enabled[setting.EventClass] = setting.IsEnabled
	}
	var missing []string
	for _, class := range auditlog.ConfigurableEventClasses {
		if _, ok := enabled[class]; !ok {
			missing = append(missing, string(class))
		}
	}
	if len(missing) > 0 {
		return Overrides{}, errutil.BadRequest(
			"Every event class except management and data-access must be included. Missing: %s", strings.Join(missing, ", "))
	}
	if enabled[auditlog.EventClassAuthorization] && !orgUsesNewPrivilegeSystem {
		return Overrides{}, errutil.BadRequest(
			"Permission denials are only recorded for organizations on the new privilege system. Upgrade the privilege system under Access Control before turning on the authorization class.")
	}
	return Overrides{enabled: enabled}, nil
}

// IsEnabled reports whether events of the class are recorded.
func (o Overrides) IsEnabled(class auditlog.EventClass) bool {
	if class.IsAlwaysRecorded() {
		return true
	}
	if isEnabled, ok := o.enabled[class]; ok {
		return isEnabled
	}
	return class.EnabledByDefault()
}

// Settings lists every class with its effective value, in display order.
func (o Overrides) Settings() []ClassSetting {
	settings := make([]ClassSetting, 0, len(auditlog.EventClasses))
	for _, class := range auditlog.EventClasses {
		settings = append(settings, ClassSetting{EventClass: class, IsEnabled: o.IsEnabled(class)})
	}
	return settings
}

// Configurable lists the classes that are stored, with their effective values.
func (o Overrides) Configurable() []ClassSetting {
	return slices.DeleteFunc(o.Settings(), func(s ClassSetting) bool { return s.EventClass.IsAlwaysRecorded() })
}

// Saved is exactly what was saved, without defaults: the shape the settings cache holds.
func (o Overrides) Saved() map[auditlog.EventClass]bool {
	saved := make(map[auditlog.EventClass]bool, len(o.enabled))
	for class, isEnabled := range o.enabled {
		saved[class] = isEnabled
	}
	return saved
}

// Switches are the two configurable classes as recording reads them.
func (o Overrides) Switches() auditlog.EventClassSwitches {
	return auditlog.EventClassSwitches{
		Authentication: o.IsEnabled(auditlog.EventClassAuthentication),
		Authorization:  o.IsEnabled(auditlog.EventClassAuthorization),
	}
}
