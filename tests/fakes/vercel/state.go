// Package vercel fakes the parts of Vercel's API that Infisical calls: the token check
// an App Connection makes, the teams, projects, custom environments and Git branches it
// lists for the sync form, a project's environment variables, which a project-scope
// secret sync writes, and a team's shared environment variables, which a team-scope
// secret sync writes.
package vercel

import (
	"net/http"
	"sync"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Account is one Vercel account, addressed by the API token a test invented. Teams are
// listed for the account but do not partition its state: a test invents one token per
// tenant, so the projects and shared variables of every team the token reaches live here.
type Account struct {
	// Username, UserID and Name describe the personal account GET /v2/user reports.
	Username string `json:"username"`
	UserID   string `json:"userId"`
	Name     string `json:"name,omitempty"`

	Teams      []Team              `json:"teams"`
	Projects   map[string]*Project `json:"projects"`
	SharedEnvs []SharedEnv         `json:"sharedEnvs"`

	mu     sync.Mutex
	mux    *http.ServeMux
	events fakenet.Emitter
	nextID int
	// clock is the last millisecond handed to a write, so every request gets a later one
	// than the request before it while the records of one batch share it, as Vercel's do.
	clock int64
}

// Team is a Vercel team the token is a member of.
type Team struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// Project holds a project's environment variables. Vercel allows several records with
// the same key as long as their targets and branches do not overlap, so this is a list,
// not a map by key.
//
// Name, TeamID, CustomEnvironments and Branches only matter to the listing the App
// Connection makes. A project the sync writes to without being seeded exists with none of
// them, since the sync addresses it by id alone.
type Project struct {
	Name   string `json:"name,omitempty"`
	TeamID string `json:"teamId,omitempty"`
	// CustomEnvironments are the project's environments beyond production, preview and
	// development. A variable targets one through customEnvironmentIds.
	CustomEnvironments []CustomEnvironment `json:"customEnvironments,omitempty"`
	// Branches are the Git branches of the connected repository.
	Branches []string `json:"branches,omitempty"`
	Envs     []Env    `json:"envs"`
}

// CustomEnvironment is a project's own environment, such as "staging".
type CustomEnvironment struct {
	ID          string `json:"id"`
	Slug        string `json:"slug"`
	Type        string `json:"type"`
	Description string `json:"description,omitempty"`
}

// Env is one environment variable record. Value is the plaintext, which Vercel itself
// only returns for some types and routes; the admin API carries it so a test can assert
// on what was delivered.
type Env struct {
	ID                   string   `json:"id"`
	Key                  string   `json:"key"`
	Value                string   `json:"value"`
	Type                 string   `json:"type"`
	Target               []string `json:"target"`
	CustomEnvironmentIDs []string `json:"customEnvironmentIds,omitempty"`
	GitBranch            string   `json:"gitBranch,omitempty"`
	Comment              string   `json:"comment,omitempty"`
	CreatedAt            int64    `json:"createdAt"`
	UpdatedAt            int64    `json:"updatedAt"`
	// ConfigurationID is set on a record created through a Vercel integration, such as
	// Infisical's old Vercel Marketplace integration.
	ConfigurationID string `json:"configurationId,omitempty"`
}

// SharedEnv is one team shared environment variable. Vercel allows several records with
// the same key as long as their targets do not overlap and at most one applies to every
// custom environment. ProjectID lists the projects that see it; it plays no part in
// that rule.
type SharedEnv struct {
	ID                           string   `json:"id"`
	Key                          string   `json:"key"`
	Value                        string   `json:"value"`
	Type                         string   `json:"type"`
	Target                       []string `json:"target"`
	ProjectID                    []string `json:"projectId"`
	ApplyToAllCustomEnvironments bool     `json:"applyToAllCustomEnvironments"`
	Comment                      string   `json:"comment,omitempty"`
	CreatedAt                    int64    `json:"createdAt"`
	UpdatedAt                    int64    `json:"updatedAt"`
}
