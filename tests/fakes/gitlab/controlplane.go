package gitlab

import (
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one GitLab access token inside fakenet.
type ControlPlane struct {
	*fakenet.Scope[Account]
}

// Open returns the account an access token addresses.
func Open(tt *testing.T, adminURL, token string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{fakenet.Open[Account](tt, adminURL, Service.Host(), token)}
}

// Hooks is a project's webhooks.
func (cp *ControlPlane) Hooks(tt *testing.T, path string) []Hook {
	tt.Helper()
	p := cp.State(tt).Projects[path]
	if p == nil {
		tt.Fatalf("gitlab: %s was never seeded", path)
	}
	return p.Hooks
}

// Push adds commits to a project's default branch and returns the body of the push event
// GitLab sends its webhooks for them.
func (cp *ControlPlane) Push(tt *testing.T, path string, commits ...Commit) map[string]any {
	tt.Helper()
	if len(commits) == 0 {
		tt.Fatal("gitlab: a push needs a commit")
	}
	cp.Seed(tt, WithProject(path, commits...))
	return pushEvent(path, cp.State(tt).Projects[path], commits)
}
