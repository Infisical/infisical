package buildkite

import (
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one Buildkite API access token inside fakenet.
//
// Everything generic comes from the embedded Scope: State, Seed, Fail, Calls,
// Received, and cleanup. Only the naming below is specific to Buildkite.
type ControlPlane struct {
	*fakenet.Scope[Account]
}

// Open returns the account a credential addresses.
func Open(tt *testing.T, adminURL, credential string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{fakenet.Open[Account](tt, adminURL, Service.Host(), credential)}
}

// Secret is one of a cluster's secrets by key, with the details Secrets leaves out.
func (cp *ControlPlane) Secret(tt *testing.T, orgSlug, clusterID, key string) (Secret, bool) {
	tt.Helper()
	org := cp.State(tt).Organizations[orgSlug]
	if org == nil || org.Clusters[clusterID] == nil {
		return Secret{}, false
	}
	for _, s := range org.Clusters[clusterID].Secrets {
		if s.Key == key {
			return s, true
		}
	}
	return Secret{}, false
}

// Secrets is a cluster's secrets by key. Empty when the cluster was never seeded or
// written to, which is itself the assertion in a test about a write that should not
// happen.
func (cp *ControlPlane) Secrets(tt *testing.T, orgSlug, clusterID string) map[string]string {
	tt.Helper()
	out := map[string]string{}
	org := cp.State(tt).Organizations[orgSlug]
	if org == nil || org.Clusters[clusterID] == nil {
		return out
	}
	for _, s := range org.Clusters[clusterID].Secrets {
		out[s.Key] = s.Value
	}
	return out
}
