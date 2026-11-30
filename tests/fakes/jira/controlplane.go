package jira

import (
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one Jira Cloud site inside fakenet.
type ControlPlane struct {
	*fakenet.Scope[Site]
}

// Open returns the site an API token addresses.
func Open(tt *testing.T, adminURL, apiToken string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{fakenet.Open[Site](tt, adminURL, Service.Host(), apiToken)}
}
