package anthropic

import (
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one Anthropic workspace inside fakenet.
type ControlPlane struct {
	*fakenet.Scope[Workspace]
}

// Open returns the workspace an API key addresses.
func Open(tt *testing.T, adminURL, apiKey string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{fakenet.Open[Workspace](tt, adminURL, Service.Host(), apiKey)}
}
