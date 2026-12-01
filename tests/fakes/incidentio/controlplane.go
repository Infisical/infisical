package incidentio

import (
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one incident.io organization inside fakenet.
type ControlPlane struct {
	*fakenet.Scope[Organization]
}

// Open returns the organization an API key addresses.
func Open(tt *testing.T, adminURL, apiKey string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{fakenet.Open[Organization](tt, adminURL, Service.Host(), apiKey)}
}

// Schedules seeds on-call schedules, appended after any already there.
func Schedules(schedules ...Schedule) any {
	return Organization{Schedules: schedules}
}

// Shifts seeds who is on call, appended after any shifts already there.
func Shifts(shifts ...Shift) any {
	return Organization{Shifts: shifts}
}
