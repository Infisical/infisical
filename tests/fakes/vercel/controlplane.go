package vercel

import (
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one Vercel account inside fakenet.
//
// Everything generic comes from the embedded Scope: State, Seed, Fail, Calls,
// Received, and cleanup. Only the naming below is specific to Vercel.
type ControlPlane struct {
	*fakenet.Scope[Account]
}

// Open returns the account a credential addresses.
func Open(tt *testing.T, adminURL, credential string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{fakenet.Open[Account](tt, adminURL, Service.Host(), credential)}
}

// Envs is a project's environment variables. Empty when nothing was ever written to
// it, which is itself the assertion in a test about a write that should not happen.
func (cp *ControlPlane) Envs(tt *testing.T, projectID string) []Env {
	tt.Helper()
	p := cp.State(tt).Projects[projectID]
	if p == nil {
		return nil
	}
	return p.Envs
}

// SharedEnvs is the account's team shared environment variables.
func (cp *ControlPlane) SharedEnvs(tt *testing.T) []SharedEnv {
	tt.Helper()
	return cp.State(tt).SharedEnvs
}

// SeedEnv seeds variable records into a project, as they were before the action.
func SeedEnv(projectID string, envs ...Env) any {
	return map[string]any{"projects": map[string]any{projectID: map[string]any{"envs": envs}}}
}

// SeedSharedEnv seeds team shared variables, as they were before the action.
func SeedSharedEnv(envs ...SharedEnv) any {
	return map[string]any{"sharedEnvs": envs}
}

// SeedProject seeds what the App Connection lists about a project: its name, team,
// custom environments and Git branches. Its variables are seeded with SeedEnv.
func SeedProject(projectID string, p Project) any {
	p.Envs = nil
	return map[string]any{"projects": map[string]any{projectID: p}}
}

// SeedTeam seeds a team the token is a member of.
func SeedTeam(t Team) any {
	return map[string]any{"teams": []Team{t}}
}
